/**
 * _shared/radar-detectors.ts — las metodologías del motor de señales.
 *
 * Un detector corre en TICKS: cada tick es una unidad acotada de trabajo
 * (una búsqueda web, una página de Apollo, un lote de sondeos, una consulta
 * de Places) que cabe de sobra en una invocación del Edge Runtime (~150 s de
 * tope). El cursor viaja en radar_detectors.cursor; cuando `done` es true el
 * ciclo terminó y el motor reprograma el detector a `cadence_hours`.
 *
 * Todos devuelven CANDIDATOS con la misma forma; el motor (radar-monitor) es
 * el único que filtra por país, deduplica por fingerprint, puntúa y guarda.
 *
 *   news / tenders     LLM + web_search (una consulta por tick)     0 créditos Apollo
 *   web_footprint      LLM + web_search de un ESTADO (sin ventana)  0 créditos Apollo
 *   hiring             Apollo ORGANIZATION search + filtros de vacantes   1 crédito Apollo / página
 *   technographics     Apollo ORGANIZATION search + tecnologías en uso    1 crédito Apollo / página
 *   site_probe         Apollo ORGANIZATION search (población) + GET portada
 *                      + DNS público (TXT/MX/DMARC) si la regla lo pide 1 crédito Apollo / página
 *   growth             Apollo ORGANIZATION search + crecimiento plantilla 1 crédito Apollo / página
 *   funding            Apollo ORGANIZATION search + rondas            1 crédito Apollo / página
 *   leadership         Apollo people search + días en el cargo      0
 *   website_visitors   Apollo people search + visitantes (cuenta propia) 0
 *   presence           Google Places Text Search                    SKU Enterprise de Google
 *   public_registry    Registros públicos (CNPJ / DENUE / registro mercantil de
 *                      Colombia): recién constituidas, o cambios de actividad o
 *                      de tamaño entre dos corridas            CNPJá por página en Brasil; gratis MX/CO
 *
 * Por qué los detectores de EMPRESA usan la búsqueda de organizaciones y no
 * la de personas (2026-09-18): /mixed_people/api_search devuelve la
 * organización de cada persona solo con `name` y banderas `has_*` — sin
 * `primary_domain`, `website_url`, `id` ni `country`. Con eso el sondeo del
 * sitio no tenía nada que leer ("0 sitios sondeados"), el filtro por país no
 * podía descartar nada y los decision makers no se podían buscar por dominio.
 * /mixed_companies/search sí trae id + dominio + sitio (1 crédito por página
 * de 100, como ya hacía funding). Leadership y website_visitors filtran por
 * la PERSONA (días en el cargo, visitas) y no tienen equivalente de empresa:
 * siguen en people search y sus señales pueden venir sin dominio.
 */

import { callLLM, LlmTimeoutError, parseLlmJson, type Engine } from "./llm.ts";
import type { ApolloAuth } from "./apollo-auth.ts";
import {
  employeeLabel, groupByOrganization, organizationSearch, peopleAsDecisionMakers, peopleSearch,
  orgDomain, toDomain, type ApolloOrg, type ApolloPerson, type OrgGroup,
} from "./radar-apollo.ts";
import { apolloBaseFilters, apolloPeopleFilters, type SellerContext } from "./radar-context.ts";
import { COUNTRY_CODE, canonicalCountry, countryLabelEs } from "./radar-geo.ts";
import { cutoffIso, recencyBlock } from "./radar-recency.ts";
import { FOOTPRINT_SYSTEM, RESEARCH_SYSTEM, filterByWindow, shapeResearchCompanies } from "./radar-research.ts";
import {
  detectTech, detectedLabels, evaluateProbeRules, fetchDnsText, fetchHomepage, probeHeadline, probeNeeds, type ProbeRules,
} from "./site-probe.ts";
import { tickChampions } from "./champion-tick.ts";
import { maxCompaniesOf, type DetectorKind, type RegistryEvent } from "./radar-plan.ts";
import {
  compactCompany, normalizeSearch, REGISTRIES, SIZE_LABEL, brState, mxState, registryForCountry,
  type RegistryCompany, type RegistryCountry, type SizeBucket,
} from "./registries.ts";
import { RegistryUnavailable, registryConfigured, searchRegistry } from "./registry-fetch.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

export interface Candidate {
  name: string;
  domain: string;
  website: string;
  apollo_org_id: string;
  country: string;          // como lo dijo la fuente (el motor lo canoniza)
  industry: string;
  employee_count: string;
  headline: string;
  why_fit: string;
  strength: "alta" | "media" | "baja";
  signal_date: string;      // YYYY-MM-DD
  evidence: { url: string; summary: string; published_at: string }[];
  facts: Record<string, unknown>;
  decision_maker_titles: string[];
  /** Ya resueltos por la propia búsqueda (gratis); si falta, el motor los busca después. */
  decision_makers?: Record<string, unknown>[];
}

export interface DetectorRow {
  id: string;
  user_id: string;
  kind: DetectorKind;
  name: string;
  config: Json;
  cursor: Json;
  weight: number;
  /** radar_detectors.stats (lo lee champion_moves para su tope mensual). */
  stats?: Json;
}

export interface TickContext {
  supa: Json;
  detector: DetectorRow;
  ctx: SellerContext;
  countries: string[];      // canónicos, del plan
  apollo: ApolloAuth | null;
  engine: Engine;
  /** Nombres de empresas que este detector ya entregó (para el prompt de noticias). */
  knownNames: string[];
  log: (msg: string) => void;
}

export interface TickResult {
  candidates: Candidate[];
  cursor: Json;
  done: boolean;
  note?: string;
  /** Claves que el motor mezcla en radar_detectors.stats (sobrevive a "Buscar ahora", que vacía el cursor). */
  statsPatch?: Record<string, unknown>;
}

/** Cuánto suele tardar un tick de cada kind: el motor no arranca uno si no le queda ese tiempo. */
export const TICK_ESTIMATE_MS: Record<DetectorKind, number> = {
  news: 100_000, tenders: 100_000, web_footprint: 100_000, hiring: 20_000, technographics: 20_000, site_probe: 45_000,
  funding: 20_000, leadership: 20_000, growth: 20_000, presence: 20_000, website_visitors: 20_000,
  champion_moves: 95_000,
  public_registry: 25_000,
};

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
const asStr = (v: unknown) => (typeof v === "string" ? v : "");
const PAGE_SIZE = 100;
// Cuántas páginas de Apollo lee un detector por ciclo. Sale de
// `config.max_companies` (el usuario lo elige por detector o para todo el
// plan; 300 por defecto): en la búsqueda de empresas cada página de 100 es un
// crédito de Apollo, en la de personas es gratis pero agrupa por empresa, así
// que el mismo número sirve de tope.
function pagesFor(t: TickContext): number {
  return Math.max(1, Math.min(10, Math.ceil(maxCompaniesOf(t.detector.config) / PAGE_SIZE)));
}
const PROBE_BATCH = 12;                 // dominios sondeados en paralelo por tick
const PROBE_TIMEOUT_MS = 8000;
const PROBE_MEMORY = 600;               // dominios recordados (no re-sondear en 30 días)
const MIN_PROBE_HTML = 1200;            // menos que esto no es una portada legible

function baseCandidate(org: ApolloOrg | null | undefined, g?: OrgGroup): Candidate {
  const domain = g ? g.domain : orgDomain(org);
  return {
    name: asStr(org?.name).trim(),
    domain,
    website: asStr(org?.website_url) || (domain ? "https://" + domain : ""),
    apollo_org_id: asStr(org?.id),
    country: asStr(org?.country),
    industry: asStr(org?.industry),
    employee_count: employeeLabel(org),
    headline: "",
    why_fit: "",
    strength: "media",
    signal_date: today(),
    evidence: [],
    facts: {},
    decision_maker_titles: [],
    decision_makers: g ? peopleAsDecisionMakers(g) : undefined,
  };
}

function linkedinJobsUrl(org: ApolloOrg | null | undefined): string {
  const li = asStr(org?.linkedin_url).replace(/\/+$/, "");
  return li ? li + "/jobs/" : "";
}

// ── news / tenders ──────────────────────────────────────────────────────────

const TENDERS_BLOCK = `\n\n=== TENDERS MODE ===\nThis query targets PUBLIC PROCUREMENT: the "companies" to return are the buyers that published a tender, call for bids, RFP or award for what the seller sells (public entities, state companies, municipalities, hospitals, universities count as companies here). signal_headline = what they are buying and the deadline/date; evidence.url = the tender's page on the portal or the official notice. Never return the bidders/winners as if they were buyers.`;

const NEWS_MAX_QUERIES = 5;
// Google Places cobra ~35 USD por cada 1,000 búsquedas con estos campos: por
// ciclo, como mucho 3 consultas × 5 ciudades y solo la primera página (20
// fichas) de cada una.
const PRESENCE_MAX_QUERIES = 3;
const PRESENCE_MAX_CITIES = 5;

async function tickNews(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  // Tope de costo (docs/PRICING.md): máximo NEWS_MAX_QUERIES consultas por
  // ciclo, cada una con `sonar` (una búsqueda puntual no necesita sonar-pro).
  const queries: string[] = (Array.isArray(cfg.queries) ? cfg.queries : []).slice(0, NEWS_MAX_QUERIES);
  const i = Math.max(0, Number(t.detector.cursor?.i) || 0);
  if (!queries.length || i >= queries.length) return { candidates: [], cursor: {}, done: true };
  const windowDays = Number(cfg.window_days) || 30;
  const isTenders = t.detector.kind === "tenders";
  // web_footprint busca un estado (una tienda, un listado), no un evento: sin
  // ventana de fechas; la evidencia tiene que mostrar la huella.
  const isFootprint = t.detector.kind === "web_footprint";
  const exclusions = [t.ctx.companyName, ...t.ctx.competitorNames, ...t.ctx.excludedNames].filter(Boolean);
  const prompt =
    t.ctx.text +
    `\n\n=== SIGNAL STRATEGY (context only — the query below is your scope) ===\n` +
    JSON.stringify({
      detector: t.detector.name,
      target_geographies: t.countries.map(countryLabelEs),
      exclusions: ["the seller's own company", "direct competitors", ...exclusions.slice(0, 40)],
      trusted_sources: Array.isArray(cfg.sources) ? cfg.sources : (Array.isArray(cfg.portals) ? cfg.portals : []),
    }, null, 2) +
    `\n\n=== YOUR SEARCH QUERY FOR THIS CALL ===\n` +
    JSON.stringify({ query: queries[i] }, null, 2) +
    (t.knownNames.length ? `\n\n=== COMPANIES ALREADY FOUND (do not repeat) ===\n${t.knownNames.slice(0, 120).join(", ")}` : "") +
    (t.countries.length
      ? `\n\n=== GEOGRAPHY (HARD REQUIREMENT) ===\nOnly companies operating in: ${t.countries.map(countryLabelEs).join(", ")}. Anything else is discarded automatically.`
      : "") +
    (isFootprint ? "" : recencyBlock(windowDays)) +
    (isTenders ? TENDERS_BLOCK : "") +
    `\n\nRun exactly one web_search with this query now and return the JSON described in your instructions.`;

  let candidates: Candidate[] = [];
  let note = "";
  try {
    const res = await callLLM({
      engine: t.engine, system: isFootprint ? FOOTPRINT_SYSTEM : RESEARCH_SYSTEM, user: prompt, maxTokens: 2500,
      webSearch: 1, ...(isFootprint ? {} : { searchAfterDate: cutoffIso(windowDays) }), claudeWebSearchTool: "web_search_20260209",
      perplexityModel: "sonar",
      // Con Claude, Haiku: una sola búsqueda y una lista corta no necesitan
      // Sonnet (antes 3× más caro por token; control de costos 2026-12-08).
      claudeModel: "claude-haiku-4-5",
      timeoutMs: 95_000, retries: 1, logPrefix: "[radar-monitor]", usageLabel: t.detector.kind,
    });
    let parsed: Json = { companies: [] };
    try { parsed = parseLlmJson(res.text); } catch { note = "respuesta ilegible, consulta omitida"; }
    // El tope por consulta respeta el de empresas del detector (config.max_companies).
    const shaped = shapeResearchCompanies(parsed, Math.min(25, maxCompaniesOf(t.detector.config)));
    const { kept, droppedOld, droppedUndated } = isFootprint
      ? { kept: shaped, droppedOld: 0, droppedUndated: 0 }
      : filterByWindow(shaped, windowDays);
    if (droppedOld || droppedUndated) note = `${droppedOld} fuera de fecha, ${droppedUndated} sin fecha`;
    candidates = kept.map((c) => ({
      name: c.name,
      domain: toDomain(c.website),
      website: c.website,
      apollo_org_id: "",
      country: c.country,
      industry: c.industry,
      employee_count: c.employee_count,
      headline: c.signal_headline || c.why_fit.slice(0, 70),
      why_fit: c.why_fit,
      strength: c.signal_strength,
      signal_date: c.signal_date || (isFootprint ? today() : ""),
      evidence: c.evidence,
      facts: { query: queries[i] },
      decision_maker_titles: c.decision_maker_titles,
    }));
  } catch (e) {
    if (!(e instanceof LlmTimeoutError)) throw e;
    note = "la búsqueda tardó demasiado y se omitió";
  }
  const next = i + 1;
  return { candidates, cursor: next >= queries.length ? {} : { i: next }, done: next >= queries.length, note };
}

// ── Apollo people search (hiring, technographics, leadership, growth, website_visitors, población del probe) ──

function needApollo(t: TickContext): ApolloAuth {
  if (!t.apollo) throw new Error("Apollo no está configurado (APOLLO_API_KEY o cuenta conectada).");
  return t.apollo;
}

async function peoplePage(t: TickContext, extra: Record<string, unknown>, page: number, titles: string[]): Promise<{ groups: OrgGroup[]; totalPages: number; people: ApolloPerson[] }> {
  const auth = needApollo(t);
  const body: Record<string, unknown> = {
    ...apolloBaseFilters(t.ctx),
    ...apolloPeopleFilters(t.ctx, titles),
    ...extra,
    page,
    per_page: PAGE_SIZE,
  };
  if (t.countries.length) body.organization_locations = t.countries.slice(0, 20);
  const r = await peopleSearch(auth, body);
  return { groups: groupByOrganization(r.people), totalPages: r.totalPages, people: r.people };
}

/**
 * Una página de EMPRESAS del ICP (/mixed_companies/search, 1 crédito de Apollo
 * por página con resultados). Es la única búsqueda que devuelve id, dominio y
 * sitio web; el país, la industria y la plantilla NO vienen (Apollo los
 * recortó de la respuesta), pero el filtro por país ya lo aplicó Apollo en
 * el servidor con `organization_locations`.
 */
async function orgPage(t: TickContext, extra: Record<string, unknown>, page: number): Promise<{ orgs: ApolloOrg[]; totalPages: number }> {
  const auth = needApollo(t);
  const body: Record<string, unknown> = {
    ...apolloBaseFilters(t.ctx),
    ...extra,
    page,
    per_page: PAGE_SIZE,
  };
  if (t.countries.length) body.organization_locations = t.countries.slice(0, 20);
  const r = await organizationSearch(auth, body);
  const own = t.ctx.ownDomain;
  const orgs = r.organizations.filter((o) => asStr(o?.name).trim() && (!own || orgDomain(o) !== own));
  // Apollo ya filtró por `organization_locations` pero no devuelve el país:
  // con un solo país en el plan el dato es cierto y sirve para puntuar.
  if (t.countries.length === 1) for (const o of orgs) if (!asStr(o.country)) o.country = t.countries[0];
  return { orgs, totalPages: r.totalPages };
}

function pagedCursor(t: TickContext): number { return Math.max(1, Number(t.detector.cursor?.page) || 1); }

function pagedNext(t: TickContext, page: number, totalPages: number): { cursor: Json; done: boolean } {
  const last = page >= Math.min(totalPages, pagesFor(t));
  return { cursor: last ? {} : { page: page + 1 }, done: last };
}

const orgPagedNext = pagedNext;

function orgNote(orgs: ApolloOrg[], page: number, candidates: number): string {
  if (!orgs.length) return page === 1 ? "Apollo no devolvió empresas para estos filtros en tus países" : `sin más empresas en la página ${page}`;
  return `${orgs.length} empresas en la página ${page}` + (candidates !== orgs.length ? `, ${candidates} con la señal` : "");
}

async function tickHiring(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const titles: string[] = Array.isArray(cfg.job_titles) ? cfg.job_titles : [];
  const within = Number(cfg.posted_within_days) || 30;
  const page = pagedCursor(t);
  const extra: Record<string, unknown> = {
    q_organization_job_titles: titles,
    organization_num_jobs_range: { min: Number(cfg.min_jobs) || 1 },
    organization_job_posted_at_range: { min: daysAgo(within), max: today() },
  };
  if (Array.isArray(cfg.job_locations) && cfg.job_locations.length) extra.organization_job_locations = cfg.job_locations;
  const { orgs, totalPages } = await orgPage(t, extra, page);
  const candidates = orgs.map((org) => {
    const c = baseCandidate(org);
    c.headline = `Vacantes activas: ${titles.slice(0, 3).join(", ")}`.slice(0, 70);
    c.why_fit = `Apollo reporta vacantes de ${titles.join(", ")} publicadas en los últimos ${within} días: el equipo que sufre el problema está creciendo.`;
    c.strength = (Number(cfg.min_jobs) || 1) >= 3 ? "alta" : "media";
    c.facts = { job_titles: titles, posted_within_days: within };
    const jobs = linkedinJobsUrl(org);
    c.evidence = jobs ? [{ url: jobs, summary: "Vacantes de la empresa en LinkedIn (según Apollo)", published_at: today() }] : [];
    return c;
  });
  return { candidates, ...orgPagedNext(t, page, totalPages), note: orgNote(orgs, page, candidates.length) };
}

async function tickTechnographics(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const using: string[] = Array.isArray(cfg.using_any) ? cfg.using_any.filter(Boolean) : [];
  // La búsqueda de empresas de Apollo solo filtra "usa X"; "no usa X" existe
  // únicamente en la de personas, que no devuelve dominios. Para cazar la
  // AUSENCIA de una herramienta está el sondeo del sitio (must_not_have).
  if (!using.length) {
    throw new Error("Este detector no está configurado con tecnologías en uso (using_any): Apollo no filtra 'no usa X' en la búsqueda de empresas. Para buscar empresas SIN una herramienta usa el sondeo del sitio web.");
  }
  const page = pagedCursor(t);
  const extra: Record<string, unknown> = { currently_using_any_of_technology_uids: using };
  if (Array.isArray(cfg.keywords) && cfg.keywords.length) extra.q_organization_keyword_tags = cfg.keywords;
  const { orgs, totalPages } = await orgPage(t, extra, page);
  const candidates = orgs.map((org) => {
    const c = baseCandidate(org);
    const what = using.slice(0, 2).join("/");
    c.headline = `Usa ${what}`.slice(0, 70);
    c.why_fit = `Según la tecnografía de Apollo usa ${using.join(", ")}: exactamente el hueco que cubre tu oferta.`;
    c.facts = { using_any: using };
    c.evidence = c.website ? [{ url: c.website, summary: "Sitio de la empresa (tecnologías según Apollo)", published_at: today() }] : [];
    return c;
  });
  return { candidates, ...orgPagedNext(t, page, totalPages), note: orgNote(orgs, page, candidates.length) };
}

async function tickLeadership(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const titles: string[] = Array.isArray(cfg.titles) ? cfg.titles : [];
  const maxDays = Number(cfg.max_days_in_role) || 90;
  const page = pagedCursor(t);
  const extra = { person_days_in_current_title_range: { max: maxDays } };
  const { groups, totalPages } = await peoplePage(t, extra, page, titles);
  const candidates = groups.map((g) => {
    const c = baseCandidate(g.org, g);
    const p = g.people[0];
    const who = asStr(p?.name) || "Nuevo decision maker";
    c.headline = `${who} es nuevo ${asStr(p?.title) || "en el cargo"}`.slice(0, 70);
    c.why_fit = `Lleva menos de ${maxDays} días en el cargo: es cuando se revisan proveedores y se compra para dejar huella.`;
    c.strength = "alta";
    c.facts = { new_in_role: g.people.slice(0, 5).map((x) => ({ name: x.name, title: x.title })), max_days_in_role: maxDays };
    const li = asStr(p?.linkedin_url);
    c.evidence = li ? [{ url: li, summary: `Perfil de ${who} (cargo reciente, según Apollo)`, published_at: today() }] : [];
    return c;
  });
  return { candidates, ...pagedNext(t, page, totalPages) };
}

function growthPct(org: ApolloOrg | null | undefined, months: number): number | null {
  const raw = months === 24 ? org?.organization_headcount_twenty_four_month_growth
    : months === 12 ? org?.organization_headcount_twelve_month_growth
    : org?.organization_headcount_six_month_growth;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.abs(n) <= 5 ? n * 100 : n); // Apollo lo da como fracción (0.25) o como %
}

async function tickGrowth(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const months = [6, 12, 24].includes(Number(cfg.months)) ? Number(cfg.months) : 6;
  const min = Number(cfg.min_growth_pct) || 20;
  const page = pagedCursor(t);
  const extra: Record<string, unknown> = {
    organization_headcount_growth_past_n_months: months,
    organization_headcount_growth_range: { min },
  };
  if (Array.isArray(cfg.keywords) && cfg.keywords.length) extra.q_organization_keyword_tags = cfg.keywords;
  const { orgs, totalPages } = await orgPage(t, extra, page);
  const candidates = orgs.map((org) => {
    const c = baseCandidate(org);
    const pct = growthPct(org, months);
    c.headline = (pct !== null ? `Plantilla +${pct} % en ${months} meses` : `Plantilla creció >${min} % en ${months} meses`).slice(0, 70);
    c.why_fit = `Crecer rápido rompe procesos: es el momento en que se compra lo que los ordena.`;
    c.strength = pct !== null && pct >= min * 2 ? "alta" : "media";
    c.facts = { growth_pct: pct, months };
    const li = asStr(org.linkedin_url);
    c.evidence = li ? [{ url: li, summary: "Página de la empresa en LinkedIn (crecimiento según Apollo)", published_at: today() }] : [];
    return c;
  });
  return { candidates, ...orgPagedNext(t, page, totalPages), note: orgNote(orgs, page, candidates.length) };
}

async function tickWebsiteVisitors(t: TickContext): Promise<TickResult> {
  const auth = needApollo(t);
  if (auth.mode === "platform") throw new Error("Visitantes web requiere tu propia cuenta de Apollo con Website Visitors conectada (la key compartida de la plataforma no ve tu sitio).");
  if (!t.ctx.ownDomain) throw new Error("El contexto no tiene el sitio web de tu empresa: sin dominio no hay visitantes que leer.");
  const cfg = t.detector.config || {};
  const days = [7, 15, 30, 60, 90].includes(Number(cfg.days)) ? Number(cfg.days) : 30;
  const intent: string[] = Array.isArray(cfg.intent) && cfg.intent.length ? cfg.intent : ["high", "medium"];
  const page = pagedCursor(t);
  const extra: Record<string, unknown> = {
    website_visitors_people_from_domains: [t.ctx.ownDomain],
    website_visitors_people_from_past: days,
    website_visitors_people_intent: intent,
    sort_by_field: "last_visited_at",
    sort_ascending: false,
  };
  if (Array.isArray(cfg.pages) && cfg.pages.length) extra.website_visitors_people_pages = cfg.pages;
  const { groups, totalPages } = await peoplePage(t, extra, page, []);
  const candidates = groups.map((g) => {
    const c = baseCandidate(g.org, g);
    const wi = asStr(g.org?.website_intent);
    c.headline = `Visitó tu sitio${wi ? " · intención " + (wi === "high" ? "alta" : wi === "medium" ? "media" : "baja") : ""} (últimos ${days} días)`.slice(0, 70);
    c.why_fit = "Alguien de esta empresa ya está mirando lo que vendes: es el lead más caliente que existe.";
    c.strength = wi === "high" ? "alta" : "media";
    c.signal_date = asStr(g.org?.website_last_visit).slice(0, 10) || today();
    c.facts = { website_intent: wi, total_visits: g.org?.website_total_visits ?? null, days };
    c.evidence = [];
    return c;
  });
  return { candidates, ...pagedNext(t, page, totalPages) };
}

// ── site_probe ──────────────────────────────────────────────────────────────

interface ProbeCursor { page?: number; queue?: string[]; seen?: Record<string, string>; orgs?: Record<string, Json>; exhausted?: boolean; fetched?: number }

async function tickSiteProbe(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const rules: ProbeRules = { must_have: cfg.must_have || [], must_not_have: cfg.must_not_have || [] };
  const cur: ProbeCursor = (t.detector.cursor && typeof t.detector.cursor === "object") ? { ...t.detector.cursor } : {};
  const seen: Record<string, string> = cur.seen || {};
  const orgs: Record<string, Json> = cur.orgs || {};
  let queue: string[] = Array.isArray(cur.queue) ? cur.queue : [];
  let page = Math.max(1, Number(cur.page) || 1);
  let exhausted = !!cur.exhausted;
  let fetched = Number(cur.fetched) || 0;   // empresas que Apollo devolvió en este ciclo
  const cutoff = Date.now() - 30 * 86400_000;

  // 1. Si la cola está vacía, traer una página más de población del ICP
  //    (búsqueda de EMPRESAS: es la única que trae el dominio a sondear).
  let pageNote = "";
  if (!queue.length && !exhausted) {
    const extra: Record<string, unknown> = {};
    if (Array.isArray(cfg.keywords) && cfg.keywords.length) extra.q_organization_keyword_tags = cfg.keywords;
    if (Array.isArray(cfg.population_using_any) && cfg.population_using_any.length) {
      extra.currently_using_any_of_technology_uids = cfg.population_using_any;
    }
    const { orgs: found, totalPages } = await orgPage(t, extra, page);
    fetched += found.length;
    for (const org of found) {
      const d = orgDomain(org);
      if (!d) continue;
      const last = seen[d] ? Date.parse(seen[d]) : 0;
      if (last && last > cutoff) continue;
      if (!queue.includes(d)) {
        queue.push(d);
        orgs[d] = { org };
      }
    }
    if (!found.length && page === 1) pageNote = "Apollo no devolvió empresas para estos filtros en tus países";
    else if (found.length && !queue.length) pageNote = `${found.length} empresas sin dominio o ya sondeadas hace menos de 30 días`;
    exhausted = page >= Math.min(totalPages, pagesFor(t));
    page += 1;
  }

  // 2. Sondear un lote: la portada y, si la regla lo pide, el DNS público.
  //    Si falta una de las dos fuentes que la regla necesita, el dominio
  //    cuenta como "sin respuesta": una regla "sin DMARC" o "sin chat" no se
  //    puede afirmar sobre lo que no se pudo leer.
  const needs = probeNeeds(rules);
  const batch = queue.slice(0, PROBE_BATCH);
  queue = queue.slice(PROBE_BATCH);
  const results = await Promise.all(batch.map(async (d) => {
    const [page, dns] = await Promise.all([
      needs.html || !needs.dns ? fetchHomepage(d, PROBE_TIMEOUT_MS) : Promise.resolve(null),
      needs.dns ? fetchDnsText(d, PROBE_TIMEOUT_MS) : Promise.resolve(null),
    ]);
    // Una portada de menos de ~1.200 caracteres es un cascarón (redirección
    // por JS, página de parking): no dice qué tiene el sitio.
    const htmlOk = !page || (page.ok && page.html.length >= MIN_PROBE_HTML);
    const dnsOk = !dns || dns.ok;
    const ok = htmlOk && dnsOk;
    const found = ok ? detectTech(page?.html || "", dns?.text || "", { selfDomain: d }) : [];
    return { domain: d, ok, found, url: page?.finalUrl || "https://" + d, usedDns: !!dns };
  }));
  const candidates: Candidate[] = [];
  const nowIso = new Date().toISOString();
  let unreachable = 0;
  for (const r of results) {
    seen[r.domain] = nowIso;
    const info = orgs[r.domain] || {};
    delete orgs[r.domain];
    if (!r.ok) { unreachable++; continue; }
    if (!evaluateProbeRules(r.found, rules)) continue;
    const c = baseCandidate(info.org);
    c.domain = r.domain;
    c.website = r.url;
    const labels = detectedLabels(r.found);
    const what = needs.html && r.usedDns ? "la portada y el DNS" : r.usedDns ? "los registros DNS" : "la portada";
    c.headline = probeHeadline(r.found, rules) || "Sitio coincide con la señal";
    c.why_fit = `Leímos ${what} de ${r.domain}: ${probeHeadline(r.found, rules).toLowerCase()}. Es el hueco exacto que cubre tu oferta.`;
    c.strength = "alta";
    c.facts = { detected: r.found, detected_labels: labels.slice(0, 20), rules };
    c.evidence = [{ url: r.url, summary: (r.usedDns ? "Sitio y DNS del dominio" : "Portada del sitio") + " (sondeo del " + nowIso.slice(0, 10) + "): " + (labels.length ? labels.slice(0, 12).join(", ") : "sin huellas conocidas"), published_at: nowIso.slice(0, 10) }];
    candidates.push(c);
  }

  // 3. Recortar memoria y decidir si el ciclo terminó.
  const keys = Object.keys(seen);
  if (keys.length > PROBE_MEMORY) {
    keys.sort((a, b) => Date.parse(seen[a]) - Date.parse(seen[b]));
    for (const k of keys.slice(0, keys.length - PROBE_MEMORY)) delete seen[k];
  }
  const done = exhausted && !queue.length;
  const cursor: ProbeCursor = done ? { seen } : { page, queue, seen, orgs, exhausted, fetched };
  const note = batch.length
    ? `${batch.length} sitios sondeados, ${candidates.length} coinciden` + (unreachable ? `, ${unreachable} sin respuesta` : "") + (queue.length ? `, ${queue.length} en cola` : "")
    : (pageNote || (done && !fetched ? "Apollo no devolvió empresas para estos filtros en tus países" : "0 sitios sondeados"));
  return { candidates, cursor, done, note };
}

// ── funding (organization search, 1 crédito de Apollo por página) ───────────

async function tickFunding(t: TickContext): Promise<TickResult> {
  const auth = needApollo(t);
  const cfg = t.detector.config || {};
  const windowDays = Number(cfg.window_days) || 90;
  const page = pagedCursor(t);
  const body: Record<string, unknown> = {
    ...apolloBaseFilters(t.ctx),
    latest_funding_date_range: { min: daysAgo(windowDays), max: today() },
    page,
    per_page: PAGE_SIZE,
  };
  if (t.countries.length) body.organization_locations = t.countries.slice(0, 20);
  if (Number(cfg.min_amount) > 0) body.latest_funding_amount_range = { min: Number(cfg.min_amount) };
  if (Array.isArray(cfg.keywords) && cfg.keywords.length) body.q_organization_keyword_tags = cfg.keywords;
  const r = await organizationSearch(auth, body);
  const stages: string[] = Array.isArray(cfg.stages) ? cfg.stages : [];
  const candidates: Candidate[] = [];
  for (const org of r.organizations) {
    if (t.ctx.ownDomain && orgDomain(org) === t.ctx.ownDomain) continue;
    const stage = asStr(org.latest_funding_stage);
    if (stages.length && stage && !stages.some((s) => stage.toLowerCase().includes(s.toLowerCase()))) continue;
    const c = baseCandidate(org);
    if (!c.name) continue;
    const date = asStr(org.latest_funding_round_date).slice(0, 10);
    const amount = asStr(org.total_funding_printed);
    c.headline = [`Ronda ${stage || "de inversión"}`, amount ? `capital total ${amount}` : "", date].filter(Boolean).join(" · ").slice(0, 70);
    c.why_fit = "Acaba de levantar capital: hay presupuesto nuevo y presión por crecer rápido.";
    c.strength = "alta";
    c.signal_date = date || today();
    c.facts = { stage, total_funding: org.total_funding ?? null, total_funding_printed: amount, round_date: date };
    const li = asStr(org.linkedin_url);
    c.evidence = [li ? { url: li, summary: "Empresa en LinkedIn (ronda según Apollo)", published_at: date || today() } : null, c.website ? { url: c.website, summary: "Sitio de la empresa", published_at: "" } : null]
      .filter(Boolean) as Candidate["evidence"];
    candidates.push(c);
  }
  const last = page >= Math.min(r.totalPages, pagesFor(t));
  return { candidates, cursor: last ? {} : { page: page + 1 }, done: last, note: `${r.organizations.length} empresas en la página ${page}` };
}

// ── presence (Google Places) ────────────────────────────────────────────────

interface PlacesCursor { qi?: number; ci?: number; token?: string }

async function tickPresence(t: TickContext): Promise<TickResult> {
  const key = Deno.env.get("GOOGLE_PLACES_API_KEY");
  if (!key) throw new Error("GOOGLE_PLACES_API_KEY no está configurada.");
  const cfg = t.detector.config || {};
  const queries: string[] = (Array.isArray(cfg.queries) ? cfg.queries : []).slice(0, PRESENCE_MAX_QUERIES);
  const cities: string[] = (Array.isArray(cfg.cities) ? cfg.cities : []).slice(0, PRESENCE_MAX_CITIES);
  const rules = cfg.rules || {};
  const cur: PlacesCursor = t.detector.cursor || {};
  let qi = Math.max(0, Number(cur.qi) || 0), ci = Math.max(0, Number(cur.ci) || 0);
  if (!queries.length || !cities.length || qi >= queries.length) return { candidates: [], cursor: {}, done: true };
  const query = queries[qi], city = cities[ci];
  const region = t.countries.length === 1 ? COUNTRY_CODE[t.countries[0]] : undefined;
  const body: Record<string, unknown> = { textQuery: `${query} en ${city}`, pageSize: 20, languageCode: "es" };
  if (region) body.regionCode = region;
  if (cur.token) body.pageToken = cur.token;
  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "nextPageToken,places.id,places.displayName,places.websiteUri,places.rating,places.userRatingCount,places.nationalPhoneNumber,places.internationalPhoneNumber,places.businessStatus,places.primaryType,places.formattedAddress,places.googleMapsUri",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google Places ${res.status}: ${text.slice(0, 200)}`);
  const data: Json = text ? JSON.parse(text) : {};
  const places: Json[] = Array.isArray(data.places) ? data.places : [];
  const candidates: Candidate[] = [];
  for (const p of places) {
    if (p.businessStatus && p.businessStatus !== "OPERATIONAL") continue;
    const website = asStr(p.websiteUri);
    const rating = Number(p.rating), reviews = Number(p.userRatingCount) || 0;
    const phone = asStr(p.internationalPhoneNumber) || asStr(p.nationalPhoneNumber);
    const reasons: string[] = [];
    if (rules.no_website && website) continue; else if (rules.no_website) reasons.push("sin sitio web");
    if (rules.no_phone && phone) continue; else if (rules.no_phone) reasons.push("sin teléfono publicado");
    if (rules.max_rating !== undefined) { if (!Number.isFinite(rating) || rating > Number(rules.max_rating)) continue; reasons.push(`${rating}★`); }
    if (rules.max_reviews !== undefined) { if (reviews > Number(rules.max_reviews)) continue; reasons.push(`${reviews} reseñas`); }
    if (rules.min_reviews !== undefined) { if (reviews < Number(rules.min_reviews)) continue; reasons.push(`${reviews} reseñas`); }
    if (!reasons.length) continue;
    const name = asStr(p.displayName?.text).trim();
    if (!name) continue;
    const c = baseCandidate(null);
    c.name = name;
    c.website = website;
    c.domain = toDomain(website);
    c.country = t.countries.length === 1 ? t.countries[0] : canonicalCountry(asStr(p.formattedAddress)) || "";
    c.industry = asStr(p.primaryType).replace(/_/g, " ") || query;
    c.headline = [...new Set(reasons)].join(" · ").slice(0, 70);
    c.headline = c.headline.charAt(0).toUpperCase() + c.headline.slice(1);
    c.why_fit = `Negocio local (${query}, ${city}) ${reasons.join(", ")}: exactamente el perfil que necesita lo que vendes.`;
    c.strength = reasons.length >= 2 ? "alta" : "media";
    c.facts = { rating: Number.isFinite(rating) ? rating : null, reviews, phone, address: asStr(p.formattedAddress), city, query, place_id: asStr(p.id) };
    c.evidence = [{ url: asStr(p.googleMapsUri) || "https://www.google.com/maps/search/" + encodeURIComponent(name + " " + city), summary: "Ficha en Google Maps", published_at: today() }];
    // Un negocio local sin sitio web no tiene decision makers en Apollo; el teléfono de la ficha es el contacto.
    c.decision_makers = website ? undefined : [];
    candidates.push(c);
  }
  // Avanzar: siguiente ciudad, luego siguiente consulta.
  // Sin paginar: la segunda página cuesta lo mismo y trae los negocios menos
  // relevantes para la consulta.
  let cursor: PlacesCursor;
  if (ci + 1 < cities.length) cursor = { qi, ci: ci + 1 };
  else if (qi + 1 < queries.length) cursor = { qi: qi + 1, ci: 0 };
  else cursor = {};
  const done = !Object.keys(cursor).length;
  return { candidates, cursor, done, note: `${places.length} fichas en "${query}, ${city}", ${candidates.length} cumplen las reglas` };
}

// ── dispatcher ──────────────────────────────────────────────────────────────

// ── public_registry (registros públicos de empresas) ────────────────────────
//
// Recorre la población del ICP en el registro oficial de cada país del plan
// (Brasil CNPJ por CNPJá, México DENUE, Colombia registro mercantil en
// datos.gov.co), hasta `max_companies` por ciclo, por país y por región.
//   new_companies    constituidas dentro de la ventana (filtro de fecha en
//                    origen). México no aplica: el DENUE no publica la fecha.
//   activity_change  la actividad registrada cambió desde la corrida anterior
//   size_change      el tramo de tamaño cambió desde la corrida anterior
// Para los cambios, cada empresa vista queda en registry_observations (solo
// service role); la primera corrida solo toma la línea base y no emite nada.

interface RegistryCursor { ci?: number; ri?: number; c?: string; n?: number }

function regionsFor(country: RegistryCountry, regions: string[]): string[] {
  const ok = regions.filter((r) => country === "Brazil" ? !!brState(r) : country === "Mexico" ? !!mxState(r) : true);
  return ok.length ? ok : [""];
}

function registryCandidate(t: TickContext, c: RegistryCompany, headline: string, why: string, strength: Candidate["strength"], date: string): Candidate {
  const cand = baseCandidate(null);
  const meta = REGISTRIES[c.registry];
  cand.name = (c.trade_name || c.legal_name).slice(0, 200);
  cand.domain = c.domain;
  cand.website = c.website || (c.domain ? "https://" + c.domain : "");
  cand.country = c.country;
  cand.industry = c.industries[0] || c.activity.description;
  cand.employee_count = c.size.label;
  cand.headline = headline.slice(0, 160);
  cand.why_fit = why;
  cand.strength = strength;
  cand.signal_date = date || today();
  const id = c.tax_id ? `${meta.tax_id_label} ${c.tax_id}` : `clave ${c.registry_id}`;
  cand.evidence = [{
    url: c.source_url,
    summary: `${meta.label}: ${id}${c.activity.description ? " · " + meta.activity_label + " " + c.activity.code + " " + c.activity.description : ""}`.slice(0, 300),
    published_at: date || today(),
  }];
  cand.facts = { registry: compactCompany(c) };
  const titles = t.detector.config?.decision_maker_titles;
  cand.decision_maker_titles = Array.isArray(titles) ? titles.slice(0, 8) : [];
  // Sin dominio no hay decision makers que buscar en Apollo: el contacto es el del registro.
  cand.decision_makers = c.domain ? undefined : [];
  return cand;
}

async function registryChanges(t: TickContext, companies: RegistryCompany[], event: RegistryEvent): Promise<Candidate[]> {
  if (!companies.length) return [];
  const ids = companies.map((c) => c.registry_id);
  const { data: prev, error } = await t.supa.from("registry_observations")
    .select("registry, registry_id, activity_code, size_bucket")
    .eq("detector_id", t.detector.id).in("registry_id", ids);
  if (error) throw new Error("registry_observations: " + error.message + " (¿falta la migración 20261017000031_public_registries.sql?)");
  const byId = new Map<string, { activity_code: string | null; size_bucket: string | null }>(
    (Array.isArray(prev) ? prev : []).map((r: Json) => [`${r.registry}|${r.registry_id}`, r]),
  );
  const now = new Date().toISOString();
  const { error: upErr } = await t.supa.from("registry_observations").upsert(companies.map((c) => ({
    detector_id: t.detector.id, registry: c.registry, registry_id: c.registry_id,
    activity_code: c.activity.code || null, size_bucket: c.size.bucket || null, last_seen_at: now,
  })), { onConflict: "detector_id,registry,registry_id" });
  if (upErr) throw new Error("registry_observations: " + upErr.message);
  const out: Candidate[] = [];
  const order: SizeBucket[] = ["micro", "small", "medium", "large"];
  for (const c of companies) {
    const p = byId.get(`${c.registry}|${c.registry_id}`);
    if (!p) continue; // primera vez que la vemos: línea base
    const meta = REGISTRIES[c.registry];
    if (event === "activity_change" && p.activity_code && c.activity.code && p.activity_code !== c.activity.code) {
      out.push(registryCandidate(t, c,
        `Cambió de actividad: ${meta.activity_label} ${p.activity_code} → ${c.activity.code}`,
        `El registro oficial muestra una actividad principal nueva (${c.activity.description || c.activity.code}): una empresa que cambia de giro rearma proveedores, sistemas y equipo.`,
        "alta", today()));
    }
    if (event === "size_change" && p.size_bucket && c.size.bucket && p.size_bucket !== c.size.bucket) {
      const grew = order.indexOf(c.size.bucket) > order.indexOf(p.size_bucket as SizeBucket);
      out.push(registryCandidate(t, c,
        `${grew ? "Creció" : "Bajó"} de tamaño: ${SIZE_LABEL[p.size_bucket as SizeBucket] || p.size_bucket} → ${SIZE_LABEL[c.size.bucket]}`,
        grew
          ? "El registro oficial la pasó a un tramo de tamaño mayor: más personas o más facturación, y procesos que ya no dan abasto."
          : "El registro oficial la pasó a un tramo menor: está recortando y revisando gastos (sirve si vendes ahorro o eficiencia).",
        grew ? "alta" : "media", today()));
    }
  }
  return out;
}

async function tickPublicRegistry(t: TickContext): Promise<TickResult> {
  const cfg = t.detector.config || {};
  const event: RegistryEvent = cfg.event || "new_companies";
  const withRegistry = t.countries.filter((c) => {
    const reg = registryForCountry(c);
    return !!reg && REGISTRIES[reg].can.search;
  }) as RegistryCountry[];
  if (!withRegistry.length) {
    throw new RegistryUnavailable("El registro público no está configurado para tus países: ninguno publica un registro de empresas que se pueda buscar (ver docs/REGISTROS.md).");
  }
  const notes: string[] = [];
  const countries = withRegistry.filter((c) => {
    const meta = REGISTRIES[registryForCountry(c)!];
    if (event === "new_companies" && !meta.can.founded) { notes.push(`${c}: ${meta.label} no publica la fecha de constitución`); return false; }
    if (event === "size_change" && !meta.can.size) { notes.push(`${c}: ${meta.label} no publica el tamaño`); return false; }
    return registryConfigured(c);
  });
  if (!countries.length) {
    if (notes.length) return { candidates: [], cursor: {}, done: true, note: notes.join(" · ") };
    throw new RegistryUnavailable("El registro de tus países no está configurado en la plataforma (CNPJA_API_KEY para Brasil, INEGI_DENUE_TOKEN para México).");
  }
  const cur: RegistryCursor = t.detector.cursor || {};
  let ci = Math.max(0, Number(cur.ci) || 0), ri = Math.max(0, Number(cur.ri) || 0);
  if (ci >= countries.length) return { candidates: [], cursor: {}, done: true };
  const country = countries[ci];
  const regions = regionsFor(country, Array.isArray(cfg.regions) ? cfg.regions : []);
  if (ri >= regions.length) ri = 0;
  const industries = Array.isArray(cfg.industries) && cfg.industries.length ? cfg.industries : t.ctx.targets.industries;
  const windowDays = Number(cfg.window_days) || 60;
  const q = normalizeSearch({
    country, industries, activity_codes: cfg.activity_codes || [], sizes: cfg.sizes || [], region: regions[ri],
    founded_from: event === "new_companies" ? daysAgo(windowDays) : "", active_only: true,
    require_phone: cfg.require_contact === "phone", require_email: cfg.require_contact === "email",
    limit: country === "Brazil" ? 25 : 50, cursor: cur.c || "",
  })!;
  const res = await searchRegistry(q);
  let candidates: Candidate[];
  if (event === "new_companies") {
    const label = (c: RegistryCompany) => c.registry === "rues" ? "Matriculada" : REGISTRIES[c.registry].kind === "import" ? "Constituida" : "Inició actividad";
    candidates = res.companies.filter((c) => c.founded_on).map((c) => registryCandidate(t, c,
      `${label(c)} el ${c.founded_on}${c.activity.description ? " · " + c.activity.description : ""}`,
      `Empresa nueva en tu ICP según el registro oficial (${REGISTRIES[c.registry].label}): en sus primeros meses elige proveedores, herramientas y banco por primera vez.`,
      "alta", c.founded_on));
  } else {
    candidates = await registryChanges(t, res.companies, event);
  }
  const seen = (Number(cur.n) || 0) + res.scanned;
  const budget = maxCompaniesOf(cfg);
  let cursor: RegistryCursor;
  if (res.next_cursor && seen < budget) cursor = { ci, ri, c: res.next_cursor, n: seen };
  else if (ri + 1 < regions.length) cursor = { ci, ri: ri + 1, c: "", n: 0 };
  else if (ci + 1 < countries.length) cursor = { ci: ci + 1, ri: 0, c: "", n: 0 };
  else cursor = {};
  const done = !Object.keys(cursor).length;
  const where = [country, regions[ri]].filter(Boolean).join(" / ");
  const note = [`${res.scanned} registros leídos en ${where}, ${candidates.length} señales`, ...res.notes, ...notes].join(" · ");
  return { candidates, cursor, done, note };
}

export async function runTick(t: TickContext): Promise<TickResult> {
  switch (t.detector.kind) {
    case "news":
    case "tenders":
    case "web_footprint": return tickNews(t);
    case "hiring": return tickHiring(t);
    case "technographics": return tickTechnographics(t);
    case "site_probe": return tickSiteProbe(t);
    case "funding": return tickFunding(t);
    case "leadership": return tickLeadership(t);
    case "growth": return tickGrowth(t);
    case "presence": return tickPresence(t);
    case "website_visitors": return tickWebsiteVisitors(t);
    case "champion_moves": return tickChampions(t);
    case "public_registry": return tickPublicRegistry(t);
  }
}
