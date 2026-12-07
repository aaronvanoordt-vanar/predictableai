/**
 * _shared/radar-plan.ts — el catálogo de detectores del Radar y la
 * validación de un plan de señales.
 *
 * Un plan = hipótesis + N detectores. Cada detector es UNA metodología con
 * su config. La IA propone el plan a partir del contexto de la empresa y del
 * Intelligence Hub (radar-plan → generate); el usuario lo aprueba, ajusta
 * pesos, apaga o agrega detectores; el motor (radar-monitor) los corre.
 *
 * TODO lo que el modelo devuelve pasa por normalizeDetector(): un kind que
 * no existe, una config sin lo mínimo o con valores fuera de rango se
 * descarta o se acota AQUÍ, en código, nunca se confía en el prompt. Espejo
 * en js/radar-live.js (DETECTOR_KINDS: etiquetas, descripciones, qué
 * integración necesita) — se cambian juntos en el mismo PR.
 */

import { isTechKey, probeKeysSpec } from "./site-probe.ts";
import { NEWS_WINDOWS, normalizeWindowDays } from "./radar-recency.ts";
import { normalizeChampionConfig } from "./champion-watch.ts";
import { ICP_INDUSTRIES, allowOnly } from "./icp-taxonomy.ts";

export type DetectorKind =
  | "news" | "tenders" | "hiring" | "technographics" | "site_probe"
  | "funding" | "leadership" | "growth" | "presence" | "website_visitors" | "web_footprint"
  | "public_registry" | "champion_moves";

export const DETECTOR_KINDS: DetectorKind[] = [
  "news", "tenders", "web_footprint", "hiring", "technographics", "site_probe",
  "funding", "leadership", "growth", "presence", "website_visitors", "public_registry", "champion_moves",
];

/**
 * Kinds que NO diseña la IA del plan: `champion_moves` no busca empresas del
 * mercado sino que sigue a personas que el usuario ya conoce (su lista de
 * champions, _shared/champion-watch.ts). Se activa desde la pestaña
 * Champions del Radar (radar-plan → champion_detector), nunca desde un plan
 * generado ni desde el Hub.
 */
export const USER_ONLY_KINDS: DetectorKind[] = ["champion_moves"];
export function isPlannerKind(kind: DetectorKind): boolean {
  return !USER_ONLY_KINDS.includes(kind);
}

/** Qué necesita cada metodología para correr. */
export type Requirement = "llm_web" | "apollo" | "apollo_user" | "places" | "probe" | "registry";

export interface KindMeta {
  label: string;
  description: string;
  requires: Requirement[];
  defaultCadenceHours: number;
  /** Fingerprint por empresa (una señal viva por detector) o por titular (cada noticia es una señal). */
  identity: "company" | "headline";
}

export const KIND_META: Record<DetectorKind, KindMeta> = {
  news: {
    label: "Noticias y anuncios",
    description: "Búsqueda web fechada: prensa, comunicados, registros oficiales, job boards.",
    requires: ["llm_web"], defaultCadenceHours: 48, identity: "headline",
  },
  tenders: {
    label: "Licitaciones y compras públicas",
    description: "Convocatorias y adjudicaciones en los portales de compras de cada país objetivo.",
    requires: ["llm_web"], defaultCadenceHours: 48, identity: "headline",
  },
  web_footprint: {
    label: "Huella pública en internet",
    description: "Búsqueda web de un ESTADO, no de una noticia: tiendas oficiales en Mercado Libre o Amazon, directorios, expositores, quejas públicas… La URL de evidencia muestra la huella.",
    requires: ["llm_web"], defaultCadenceHours: 168, identity: "company",
  },
  hiring: {
    label: "Contrataciones",
    description: "Empresas con vacantes activas para los cargos que delatan la necesidad (Apollo, 1 crédito de Apollo por página).",
    requires: ["apollo"], defaultCadenceHours: 72, identity: "company",
  },
  technographics: {
    label: "Tecnologías en uso",
    description: "Empresas que usan ciertas herramientas, según Apollo (1 crédito de Apollo por página). Para 'no usa X' está el sondeo del sitio.",
    requires: ["apollo"], defaultCadenceHours: 72, identity: "company",
  },
  site_probe: {
    label: "Huella digital del sitio",
    description: "Se lee la portada pública del sitio y el DNS del dominio: ~180 huellas (Meta Business Manager, botón de WhatsApp sin plataforma, bots de menús, marketplaces, pasarelas de pago, email marketing, DMARC…). Población: Apollo, 1 crédito de Apollo por página.",
    requires: ["apollo", "probe"], defaultCadenceHours: 72, identity: "company",
  },
  funding: {
    label: "Financiamiento",
    description: "Rondas de inversión recientes en el ICP (Apollo, 1 crédito de Apollo por página).",
    requires: ["apollo"], defaultCadenceHours: 72, identity: "company",
  },
  leadership: {
    label: "Cambios de liderazgo",
    description: "Decision makers nuevos en el cargo: los primeros 90 días son cuando se compra.",
    requires: ["apollo"], defaultCadenceHours: 48, identity: "company",
  },
  growth: {
    label: "Crecimiento de plantilla",
    description: "Empresas del ICP cuya plantilla creció más de X % en 6-24 meses (Apollo, 1 crédito de Apollo por página).",
    requires: ["apollo"], defaultCadenceHours: 72, identity: "company",
  },
  presence: {
    label: "Presencia digital local",
    description: "Negocios en Google Maps sin sitio web, con pocas reseñas o mala calificación (Google Places).",
    requires: ["places"], defaultCadenceHours: 168, identity: "company",
  },
  website_visitors: {
    label: "Visitantes de tu sitio",
    description: "Empresas que visitaron tu web (Apollo Website Visitors, requiere tu cuenta de Apollo con esa función).",
    requires: ["apollo_user"], defaultCadenceHours: 6, identity: "company",
  },
  public_registry: {
    label: "Registros públicos de empresas",
    description: "Empresas recién constituidas, o que cambiaron de actividad o de tamaño, según el registro oficial de cada país (CNPJ en Brasil, DENUE en México, registro mercantil en Colombia). Llega a la pyme que Apollo no tiene.",
    requires: ["registry"], defaultCadenceHours: 168, identity: "company",
  },
  champion_moves: {
    label: "Tus champions cambian de empresa",
    description: "Sigue a quienes ya te compraron o te respondieron bien (tu lista de champions): si Apollo los ubica en otra empresa, la nueva empresa es una señal. Con la key compartida, 2 créditos por persona encontrada.",
    // Una señal por persona y empresa nueva: el titular lleva el nombre.
    requires: ["apollo"], defaultCadenceHours: 24, identity: "headline",
  },
};

/** Qué mira el detector de registros públicos. */
export const REGISTRY_EVENTS = ["new_companies", "activity_change", "size_change"] as const;
export type RegistryEvent = typeof REGISTRY_EVENTS[number];
export const REGISTRY_WINDOWS = [30, 60, 90, 180] as const;

export function isDetectorKind(v: unknown): v is DetectorKind {
  return typeof v === "string" && (DETECTOR_KINDS as string[]).includes(v);
}

// ── helpers ─────────────────────────────────────────────────────────────────

function asStr(v: unknown, max = 200): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function strList(v: unknown, max: number, maxLen = 120): string[] {
  if (!Array.isArray(v)) return typeof v === "string" && v.trim() ? [v.trim().slice(0, maxLen)] : [];
  const out: string[] = [];
  for (const x of v) {
    const s = asStr(x, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
function intIn(v: unknown, min: number, max: number, dflt: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}
function bool(v: unknown): boolean { return v === true || v === "true" || v === 1; }
function techUid(s: string): string {
  return s.toLowerCase().replace(/[\s.]+/g, "_").replace(/[^a-z0-9_]/g, "");
}

// ── config por kind ─────────────────────────────────────────────────────────

export interface NormalizedDetector {
  kind: DetectorKind;
  name: string;
  rationale: string;
  weight: number;
  cadence_hours: number;
  decision_maker_titles: string[];
  config: Record<string, unknown>;
  /** Índice (0-based) de la señal del análisis de mercado que cubre este detector, si aplica. */
  signal_index?: number;
}

/**
 * Devuelve la config válida para el kind, o null si no tiene lo mínimo
 * para correr (y entonces el detector se descarta).
 */
/**
 * Cuántas empresas revisa un detector en cada corrida (2026-09-18, a petición
 * del usuario: "que pueda escoger cuántas empresas debe buscar el radar").
 * Vive en `config.max_companies` (columna que el usuario sí puede editar) y
 * aplica a todos los kinds: en los de Apollo decide cuántas páginas de 100 se
 * leen (= créditos de Apollo en la búsqueda de empresas), en noticias y
 * licitaciones acota cuántas empresas pide el prompt, en Places cuántas fichas.
 */
export const MAX_COMPANIES_OPTIONS = [25, 50, 100, 200, 300, 500, 1000] as const;
export const DEFAULT_MAX_COMPANIES = 300;
export function maxCompaniesOf(config: unknown): number {
  // deno-lint-ignore no-explicit-any
  const c: any = config && typeof config === "object" ? config : {};
  return intIn(c.max_companies, 25, 1000, DEFAULT_MAX_COMPANIES);
}

export function normalizeConfig(kind: DetectorKind, raw: unknown): Record<string, unknown> | null {
  const cfg = normalizeKindConfig(kind, raw);
  if (!cfg) return null;
  // deno-lint-ignore no-explicit-any
  const c: any = raw && typeof raw === "object" ? raw : {};
  if (c.max_companies !== undefined && c.max_companies !== null && c.max_companies !== "") {
    cfg.max_companies = maxCompaniesOf(c);
  }
  // De qué receta de la biblioteca salió (radar-recipes.ts): la UI la marca como "agregada".
  if (typeof c.recipe_id === "string" && /^[a-z0-9_]{2,40}$/.test(c.recipe_id)) cfg.recipe_id = c.recipe_id;
  return cfg;
}

function normalizeKindConfig(kind: DetectorKind, raw: unknown): Record<string, unknown> | null {
  // deno-lint-ignore no-explicit-any
  const c: any = raw && typeof raw === "object" ? raw : {};
  switch (kind) {
    case "news": {
      const queries = strList(c.queries, 12, 200);
      if (!queries.length) return null;
      return {
        queries,
        sources: strList(c.sources, 8, 80),
        window_days: NEWS_WINDOWS.includes(Number(c.window_days)) ? Number(c.window_days) : normalizeWindowDays(c.window_days ?? 30),
      };
    }
    case "tenders": {
      const queries = strList(c.queries, 12, 200);
      if (!queries.length) return null;
      return {
        queries,
        portals: strList(c.portals, 8, 80),
        window_days: NEWS_WINDOWS.includes(Number(c.window_days)) ? Number(c.window_days) : 30,
      };
    }
    case "hiring": {
      const job_titles = strList(c.job_titles, 10, 80);
      if (!job_titles.length) return null;
      return {
        job_titles,
        min_jobs: intIn(c.min_jobs, 1, 500, 1),
        posted_within_days: intIn(c.posted_within_days, 7, 180, 30),
        job_locations: strList(c.job_locations, 10, 60),
      };
    }
    case "technographics": {
      // Solo "usa X": la búsqueda de empresas de Apollo (la única que devuelve
      // dominios) no filtra "no usa X". La ausencia de una herramienta se caza
      // con site_probe.must_not_have.
      const using_any = strList(c.using_any, 15, 60).map(techUid).filter(Boolean);
      if (!using_any.length) return null;
      return { using_any, keywords: strList(c.keywords, 6, 60) };
    }
    case "site_probe": {
      const must_have = strList(c.must_have, 8, 40).filter(isTechKey);
      const must_not_have = strList(c.must_not_have, 8, 40).filter(isTechKey);
      if (!must_have.length && !must_not_have.length) return null;
      // population_using_any: tecnologías de Apollo que acotan la POBLACIÓN a
      // sondear (p. ej. solo tiendas Shopify y después "sin Klaviyo").
      return {
        must_have, must_not_have, keywords: strList(c.keywords, 6, 60),
        population_using_any: strList(c.population_using_any, 10, 60).map(techUid).filter(Boolean),
      };
    }
    case "web_footprint": {
      const queries = strList(c.queries, 12, 200);
      if (!queries.length) return null;
      return { queries, sources: strList(c.sources, 8, 80) };
    }
    case "funding": {
      return {
        window_days: intIn(c.window_days, 14, 365, 90),
        min_amount: intIn(c.min_amount, 0, 1_000_000_000, 0),
        stages: strList(c.stages, 8, 40).map((s) => s.toLowerCase()),
        keywords: strList(c.keywords, 6, 60),
      };
    }
    case "leadership": {
      const titles = strList(c.titles, 10, 80);
      if (!titles.length) return null;
      return { titles, max_days_in_role: intIn(c.max_days_in_role, 30, 365, 90) };
    }
    case "growth": {
      const months = [6, 12, 24].includes(Number(c.months)) ? Number(c.months) : 6;
      return { months, min_growth_pct: intIn(c.min_growth_pct, 5, 500, 20), keywords: strList(c.keywords, 6, 60) };
    }
    case "presence": {
      const queries = strList(c.queries, 8, 80);
      const cities = strList(c.cities, 15, 60);
      if (!queries.length || !cities.length) return null;
      const r = c.rules && typeof c.rules === "object" ? c.rules : {};
      const rules: Record<string, unknown> = {};
      if (bool(r.no_website)) rules.no_website = true;
      if (bool(r.no_phone)) rules.no_phone = true;
      if (r.max_rating !== undefined && r.max_rating !== null && r.max_rating !== "") rules.max_rating = Math.max(1, Math.min(5, Number(r.max_rating) || 5));
      if (r.max_reviews !== undefined && r.max_reviews !== null && r.max_reviews !== "") rules.max_reviews = intIn(r.max_reviews, 0, 100000, 20);
      if (r.min_reviews !== undefined && r.min_reviews !== null && r.min_reviews !== "") rules.min_reviews = intIn(r.min_reviews, 0, 100000, 50);
      if (!Object.keys(rules).length) return null;
      return { queries, cities, rules };
    }
    case "public_registry": {
      // Industrias del ICP (vacío = las del contexto al correr) y/o códigos de
      // actividad propios del registro (CNAE / SCIAN / CIIU, prefijos).
      const event: RegistryEvent = (REGISTRY_EVENTS as readonly string[]).includes(c.event) ? c.event : "new_companies";
      const sizes = strList(c.sizes, 4, 10).filter((x) => ["micro", "small", "medium", "large"].includes(x));
      const contact = ["phone", "email"].includes(c.require_contact) ? c.require_contact : "";
      return {
        event,
        window_days: (REGISTRY_WINDOWS as readonly number[]).includes(Number(c.window_days)) ? Number(c.window_days) : 60,
        industries: allowOnly(c.industries, ICP_INDUSTRIES, 10),
        activity_codes: strList(c.activity_codes, 20, 12).map((x) => x.replace(/\D+/g, "")).filter((x) => x.length >= 2),
        sizes,
        regions: strList(c.regions, 6, 60),
        require_contact: contact,
      };
    }
    case "website_visitors": {
      const days = [7, 15, 30, 60, 90].includes(Number(c.days)) ? Number(c.days) : 30;
      const intent = strList(c.intent, 3, 10).map((s) => s.toLowerCase()).filter((s) => ["low", "medium", "high"].includes(s));
      return { days, intent: intent.length ? intent : ["high", "medium"], pages: strList(c.pages, 6, 120) };
    }
    case "champion_moves":
      return { ...normalizeChampionConfig(c) };
  }
}

/** Un detector tal como lo escribió el modelo (o el usuario) → válido o null. */
export function normalizeDetector(raw: unknown): NormalizedDetector | null {
  // deno-lint-ignore no-explicit-any
  const d: any = raw && typeof raw === "object" ? raw : null;
  if (!d || !isDetectorKind(d.kind)) return null;
  const kind: DetectorKind = d.kind;
  const config = normalizeConfig(kind, d.config);
  if (!config) return null;
  const meta = KIND_META[kind];
  const name = asStr(d.name, 90) || meta.label;
  const si = Number(d.signal_index);
  return {
    ...(Number.isInteger(si) && si >= 0 && si < 20 ? { signal_index: si } : {}),
    kind,
    name,
    rationale: asStr(d.rationale, 400),
    weight: intIn(d.weight, 0, 100, 60),
    cadence_hours: intIn(d.cadence_hours, 1, 720, meta.defaultCadenceHours),
    decision_maker_titles: strList(d.decision_maker_titles, 8, 60),
    config,
  };
}

/**
 * La respuesta del modelo a «convierte esta descripción en UN detector del
 * kind X». El prompt lleva PLAN_JSON_SPEC, así que el modelo a menudo responde
 * con la forma del plan ({ hypothesis, detectors: [...] }) o deja los campos
 * de la config sueltos arriba; antes eso daba null y el usuario veía «No se
 * pudo convertir la descripción…» (2026-12-07, botón «Vigilar en el Radar» del
 * Hub). Se acepta cualquiera de esas formas y el kind lo decide el usuario.
 * Para news/tenders, si el modelo no dejó consultas, se buscan las palabras
 * de la propia descripción: nunca se inventa otra señal.
 */
export function detectorFromReply(raw: unknown, kind: DetectorKind, description: string): NormalizedDetector | null {
  // deno-lint-ignore no-explicit-any
  let d: any = raw && typeof raw === "object" ? raw : {};
  if (Array.isArray(d)) d = d[0] || {};
  if (Array.isArray(d.detectors) && d.detectors.length) {
    // deno-lint-ignore no-explicit-any
    d = d.detectors.find((x: any) => x && x.kind === kind) || d.detectors[0] || {};
  } else if (d.detector && typeof d.detector === "object") {
    d = d.detector;
  }
  if (!d || typeof d !== "object") d = {};
  const config = d.config && typeof d.config === "object" && !Array.isArray(d.config) ? { ...d.config } : { ...d };
  const candidate = { ...d, kind, config };
  const det = normalizeDetector(candidate);
  if (det) return det;
  if (kind !== "news" && kind !== "tenders") return null;
  const text = String(description || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const sentences = text.split(/(?<=[.;:])\s+/).map((s) => s.replace(/[.;:]+$/, "").trim()).filter((s) => s.length >= 8);
  const queries = [...new Set([...(sentences.length ? sentences : [text]).map((s) => s.slice(0, 200))])].slice(0, 4);
  return normalizeDetector({ ...candidate, config: { ...config, queries } });
}

export interface NormalizedPlan {
  hypothesis: string;
  countries_override: string[];
  detectors: NormalizedDetector[];
}

/** El plan entero: descarta detectores inválidos, deduplica por kind+nombre, acota a MAX_DETECTORS. */
export const MAX_DETECTORS = 12;

export function normalizePlan(raw: unknown): NormalizedPlan {
  // deno-lint-ignore no-explicit-any
  const p: any = raw && typeof raw === "object" ? raw : {};
  const detectors: NormalizedDetector[] = [];
  const seen = new Set<string>();
  for (const d of Array.isArray(p.detectors) ? p.detectors : []) {
    const n = normalizeDetector(d);
    if (!n || !isPlannerKind(n.kind)) continue;
    const key = n.kind + "|" + n.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    detectors.push(n);
    if (detectors.length >= MAX_DETECTORS) break;
  }
  return {
    hypothesis: asStr(p.hypothesis, 900),
    countries_override: strList(p.countries_override, 10, 40),
    detectors,
  };
}

// ── plan desde el análisis de mercado (2026-09-23) ──────────────────────────

/**
 * Alcance por defecto de cada detector según el ticket promedio: con un
 * ticket alto conviene revisar menos cuentas y mejor elegidas; con uno bajo,
 * volumen. El usuario lo cambia después con el selector "Alcance".
 */
export function reachForDealSize(dealSize: unknown): number {
  switch (String(dealSize || "")) {
    case "<1k": return 1000;
    case "1k-5k": return 500;
    case "5k-20k": return 300;
    case "20k-50k": return 200;
    case "50k-100k": return 100;
    case "100k+": return 50;
    default: return DEFAULT_MAX_COMPANIES;
  }
}

export interface AnalysisSignal { signal: string; evidence: string; why: string; detector_kind: string; priority?: string }

/**
 * Red de seguridad del "un detector por señal": si el modelo dejó una señal
 * del análisis sin detector, se cubre con una búsqueda de noticias fechada
 * armada con el texto de la señal y los países del plan. Nunca se inventa
 * otra señal: solo se usa lo que el usuario confirmó.
 */
export function fallbackDetectorForSignal(sig: AnalysisSignal, index: number, countries: string[]): NormalizedDetector {
  const where = countries.slice(0, 3);
  const queries = [sig.signal, ...where.map((c) => `${sig.signal} ${c}`)];
  if (sig.evidence) queries.push(`${sig.signal} ${sig.evidence}`);
  const det = normalizeDetector({
    kind: "news",
    name: sig.signal.slice(0, 60),
    rationale: sig.why || `Señal confirmada en tu análisis de mercado. Se ve en: ${sig.evidence || "noticias"}.`,
    weight: sig.priority === "high" ? 75 : 60,
    cadence_hours: KIND_META.news.defaultCadenceHours,
    decision_maker_titles: [],
    config: { queries: queries.slice(0, 6), sources: sig.evidence ? [sig.evidence] : [], window_days: 30 },
    signal_index: index,
  });
  // news con queries no vacías nunca da null; el ! documenta esa garantía.
  return det!;
}

/** Devuelve los detectores + uno de respaldo por cada señal que quedó sin cubrir. */
export function coverSignals(detectors: NormalizedDetector[], signals: AnalysisSignal[], countries: string[]): {
  detectors: NormalizedDetector[]; filled: number[];
} {
  const covered = new Set(detectors.map((d) => d.signal_index).filter((i): i is number => typeof i === "number"));
  const filled: number[] = [];
  const out = detectors.slice();
  signals.forEach((sig, i) => {
    if (covered.has(i)) return;
    out.push(fallbackDetectorForSignal(sig, i, countries));
    filled.push(i);
  });
  return { detectors: out.slice(0, MAX_DETECTORS), filled };
}

// ── identidad de una señal ──────────────────────────────────────────────────

export function normHeadline(t: unknown): string {
  return String(t ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Misma empresa, mismo detector → misma señal (se refresca last_seen_at),
 * salvo en noticias/licitaciones, donde cada titular distinto es una señal
 * nueva (una empresa puede dar dos noticias distintas en un mes).
 */
export function signalFingerprint(input: {
  kind: DetectorKind; detectorId: string; domain: string; name: string; headline: string;
}): string {
  const company = (input.domain || "").toLowerCase() || "name:" + normHeadline(input.name);
  if (KIND_META[input.kind].identity === "headline") {
    return `${input.kind}|${company}|${normHeadline(input.headline).slice(0, 80)}`;
  }
  return `${input.detectorId}|${company}`;
}

// ── el JSON que le pedimos al modelo ────────────────────────────────────────

const PROBE_KEYS = probeKeysSpec();

export const PLAN_JSON_SPEC = `{
  "hypothesis": "3-5 sentences in neutral Latin-American Spanish (tuteo), addressed to the seller: which buying signals you will monitor and why each one means a company needs them NOW. Concrete, no filler.",
  "countries_override": ["ONLY if the seller's TARGET DESCRIPTION explicitly names other countries than the context: canonical English names (e.g. 'Mexico', 'Peru'). Otherwise []."],
  "detectors": [
    {
      "kind": "news | tenders | web_footprint | hiring | technographics | site_probe | funding | leadership | growth | presence | website_visitors | public_registry",
      "name": "≤ 60 chars, Spanish, what this detector hunts (e.g. 'Vacantes de SDR abiertas', 'Sin automatización de WhatsApp')",
      "rationale": "1-2 sentences, Spanish: why this observable fact means the company needs the seller now",
      "weight": 0-100 (how strongly this signal predicts a purchase; spread the values, do not cluster),
      "cadence_hours": how often to re-run (news/tenders 48, leadership 48, hiring/funding/technographics/site_probe/growth 72, web_footprint/presence/public_registry 168, website_visitors 6; lower values are raised to these floors),
      "decision_maker_titles": ["3-6 English job titles of who buys this at the target company"],
      "config": { see CONFIG BY KIND },
      "signal_index": "0-based index of the MARKET ANALYSIS signal this detector covers (omit if it covers none)"
    }
  ]
}

CONFIG BY KIND (every field shown is required unless marked optional):
- news:            { "queries": ["3-5 concrete web-search queries, in the language of the sources (Spanish for LATAM), each a DIFFERENT way into the signal, written to surface dated recent items (press, filings, job boards, announcements)"], "sources": ["kinds of sources to trust"], "window_days": 7|30|90|180|365 }
- web_footprint:   { "queries": ["3-5 web-search queries that surface companies in a STATE (not a dated event): official stores on a marketplace (e.g. 'site:mercadolibre.com.mx tienda oficial cosmética'), sellers on Amazon/Shopee/Falabella, members of an association or directory, exhibitors listed on a trade-fair site, companies with public complaints on Reclame Aqui/Profeco/Google reviews, app pages with bad reviews. Use site: operators and local-language terms"], "sources": ["kinds of pages that prove the footprint"] } — no date window: the evidence URL must SHOW the footprint (the store page, the listing, the complaint).
- tenders:         { "queries": ["3-5 queries against public-procurement portals of the target countries (SECOP II Colombia, CompraNet México, Mercado Público Chile, SEACE Perú, COMPR.AR Argentina, PLACE España, SAM.gov USA…) for the goods/services the seller sells"], "portals": ["portal names"], "window_days": 30|90 }
- hiring:          { "job_titles": ["2-8 job titles whose active postings reveal the need, in English (Apollo)"], "min_jobs": 1, "posted_within_days": 30, "job_locations": ["optional cities/countries"] }
- technographics:  { "using_any": ["Apollo technology uids the target USES, e.g. 'salesforce', 'hubspot', 'shopify', 'wordpress_org', 'zendesk', 'intercom'"] } — non-empty. There is NO "not using" filter: to hunt for the ABSENCE of a tool use site_probe with must_not_have. Combine with the seller's ICP automatically.
- site_probe:      { "must_have": ["keys"], "must_not_have": ["keys"], "keywords": ["optional Apollo keyword tags to narrow the population, e.g. 'restaurant', 'dental clinic'"], "population_using_any": ["optional Apollo technology uids to narrow the population, e.g. 'shopify'"] } — reads the company's homepage AND its public DNS records (TXT/MX/DMARC). Every must_have key must be present (use a group for "any of"); no must_not_have key may be present. Keys by category:
${PROBE_KEYS}
  Examples: "sells WhatsApp automation" → { "must_have": ["any_whatsapp_button"], "must_not_have": ["any_whatsapp_platform", "any_chatbot"] } (WhatsApp answered by hand) or { "must_have": ["any_rule_bot"] } (rigid menu bot to replace); "sells Meta ads / social commerce" → { "must_have": ["meta_domain_verification"] } (domain verified in Meta Business Manager) or { "must_have": ["any_social"], "must_not_have": ["any_ads_pixel"] }; "sells marketplace tech" → { "must_have": ["any_marketplace"] } or { "must_have": ["any_ecommerce"], "must_not_have": ["any_marketplace"] }; "sells email security" → { "must_not_have": ["dmarc_enforced"] }.
- funding:         { "window_days": 90, "min_amount": 0 (USD, optional), "stages": ["optional: seed, series_a, series_b…"] }
- leadership:      { "titles": ["2-8 buyer titles in English"], "max_days_in_role": 90 }
- growth:          { "months": 6|12|24, "min_growth_pct": 20 }
- presence:        { "queries": ["1-3 business-type phrases in the local language, e.g. 'clínica dental', 'restaurante'"], "cities": ["3-5 cities in the target countries"], "rules": { "no_website": true|false, "no_phone": true|false, "max_rating": 4.0 (optional), "max_reviews": 20 (optional), "min_reviews": 50 (optional) } } — at least one rule.
- website_visitors:{ "days": 30, "intent": ["high","medium"], "pages": ["optional path fragments, e.g. '/precios'"] }
- public_registry: { "event": "new_companies" | "activity_change" | "size_change", "window_days": 30|60|90|180 (new_companies only), "industries": ["optional ICP industry values (same taxonomy as the context); empty = the seller's ICP industries"], "activity_codes": ["optional official activity-code prefixes: CNAE (Brazil) / CIIU (Colombia) 2-4 digits, SCIAN (Mexico) 2-6 digits"], "sizes": ["optional: micro | small | medium | large"], "regions": ["optional states: Brazilian UF like 'SP', Mexican state like 'Jalisco', Colombian chamber city like 'Medellín'"], "require_contact": "" | "phone" | "email" } — reads the official company registry: Brazil (CNPJ), Mexico (DENUE) and Colombia (Confecámaras). Only useful when the seller targets one of those countries. Best for sellers whose buyers are SMBs and newly formed companies (accounting, banking, payroll, insurance, POS, software for small businesses, office supplies, web design, legal). new_companies finds companies incorporated in the window (not available in Mexico: DENUE has no incorporation date); activity_change / size_change report companies whose registered activity or size bracket changed between two runs (the first run only takes a baseline).`;
