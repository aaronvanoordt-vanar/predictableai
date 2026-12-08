/**
 * _shared/radar-planner.ts — la IA que diseña el plan de señales.
 *
 * Tres llamadas, las tres devuelven JSON que pasa por radar-plan.ts antes
 * de tocar la base:
 *   generatePlan        contexto + Hub + prompt del usuario → plan completo
 *   detectorFromText    "quiero empresas que…" → config de UN detector
 *   detectorsFromHub    lo nuevo del Hub → 0-3 detectores adicionales
 *
 * Compartido por radar-plan (a pedido del usuario) y radar-monitor (cuando
 * el Hub publica un reporte nuevo, el plan se actualiza solo).
 */

import { callLLM, parseLlmJson, type Engine } from "./llm.ts";
import { canonicalCountries } from "./radar-geo.ts";
import {
  DETECTOR_KINDS, KIND_META, PLAN_JSON_SPEC, coverSignals, detectorFromReply, isPlannerKind, normalizePlan,
  type AnalysisSignal, type DetectorKind, type NormalizedDetector, type NormalizedPlan, type Requirement,
} from "./radar-plan.ts";
import type { SellerContext } from "./radar-context.ts";
import { fillDetectorPlaceholders, recipesPromptBlock } from "./radar-recipes.ts";

export interface Availability {
  llm_web: boolean;
  apollo: boolean;
  apollo_user: boolean;
  places: boolean;
  probe: boolean;
  /** Algún país del plan tiene registro público que se puede buscar (Brasil, México, Colombia, Argentina, Chile, Perú, Ecuador, Rep. Dominicana, Uruguay). */
  registry: boolean;
}

export function kindAvailable(kind: DetectorKind, av: Availability): boolean {
  return KIND_META[kind].requires.every((r: Requirement) => av[r]);
}

function availabilityBlock(av: Availability, sellerText = ""): string {
  const ok = DETECTOR_KINDS.filter((k) => isPlannerKind(k) && kindAvailable(k, av));
  const ko = DETECTOR_KINDS.filter((k) => isPlannerKind(k) && !kindAvailable(k, av));
  return `\n\n=== AVAILABLE DETECTOR KINDS ===\nUse ONLY these kinds: ${ok.join(", ")}.` +
    (ko.length ? `\nNOT available for this account right now (do not propose them): ${ko.join(", ")}.` : "") +
    recipesPromptBlock((k) => kindAvailable(k, av), sellerText);
}

const PLAN_SYSTEM = `You are the "Radar" strategist of a B2B sales-intelligence platform. Given a seller's company context (and, when present, what their Intelligence Hub says the market is doing), design a PLAN OF BUYING SIGNALS: a set of DETECTORS, each a different, concrete, observable methodology that finds companies that need this seller RIGHT NOW.

Think like the best outbound strategist alive. A buying signal is any observable fact that raises the probability of a purchase in the next weeks: a job posting for the role that will own the problem; a tool the company lacks (or has) on its website; a funding round; a new decision maker in their first 90 days; headcount growth; a public tender for exactly what the seller sells; a local business with no website; a company that visited the seller's site. Reason from the seller's OFFER to the FACT that reveals the need.

Do NOT settle for what a database filters (industry, size, "uses HubSpot") nor for generic news queries: the strongest detectors read the company's own digital footprint. site_probe reads every company's homepage AND its public DNS (~180 fingerprints: Meta Business Manager domain verification, WhatsApp buttons vs. WhatsApp platforms vs. rigid menu bots vs. AI bots, marketplace store links, delivery apps, payment gateways, shipping, email marketing, reviews, booking, ATS, cookie consent, CMS/site builders, Google Workspace / Microsoft 365, SPF/DMARC, stale copyright, careers/franchise/distributor pages…). web_footprint finds companies by a public STATE on the internet (official stores on Mercado Libre/Amazon, directories, trade-fair exhibitor lists, public complaints). At least half of the plan should be site_probe or web_footprint when the seller's offer touches anything visible on a website. Examples:
- Sells WhatsApp AI automation (like Botmaker) → site_probe { must_have: ["any_whatsapp_button"], must_not_have: ["any_whatsapp_platform","any_chatbot"] } (WhatsApp answered by hand) + site_probe { must_have: ["any_rule_bot"], must_not_have: ["chatbot_ai"] } (rigid menu bot to replace) + hiring for "customer service agent" / "community manager" + web_footprint on public complaints about unanswered WhatsApp.
- Sells Facebook/Instagram ads or social commerce → site_probe { must_have: ["meta_domain_verification"] } (Meta Business Manager active) + site_probe { must_have: ["meta_domain_verification"], must_not_have: ["meta_pixel"] } + site_probe { must_have: ["any_social"], must_not_have: ["any_ads_pixel"] }.
- Sells tech for marketplace sellers → site_probe { must_have: ["any_marketplace"] } + web_footprint { queries: ["site:{ml_site} tienda oficial {industry}", "marcas {industry} venden en Amazon {country}"] } + site_probe { must_have: ["any_ecommerce"], must_not_have: ["any_marketplace"] } + hiring for "Marketplace Manager".
- Sells sales-predictability SaaS → hiring for SDR/AE titles, leadership (new VP Sales / CRO, ≤ 90 days), technographics using_any ["hubspot","pipedrive","salesforce"], news about missed-quota / restructured sales teams.
- Sells asset liquidation in Mexico → news on concurso mercantil filings, tenders for auction services, leadership (new CFO / restructuring officer).
- Sells to SMBs in Brazil, Mexico, Colombia, Argentina, Chile, Ecuador or the Dominican Republic (accounting, banking, payroll, POS, insurance, small-business software) → public_registry { event: "new_companies", window_days: 60 } (companies incorporated in the window, straight from the official registry: Apollo barely has them) + public_registry { event: "size_change" } for companies moving to a bigger size bracket.
- Sells cybersecurity → news on breaches/regulatory fines in the target countries, hiring for CISO / security analyst, technographics using_any ["wordpress_org","woocommerce"] (self-hosted stacks that get breached).

Rules:
- 5 to 10 detectors, each a DIFFERENT methodology or a different sub-segment; never two detectors that would return the same companies.
- Use ONLY the detector kinds listed as available. Every detector's config MUST follow CONFIG BY KIND exactly (field names and value types); a detector with a wrong or empty config is discarded automatically.
- Geography: the seller sells ONLY in the countries of their context. If the user's TARGET DESCRIPTION explicitly names other countries, put them in countries_override (canonical English names); otherwise countries_override = [].
- If the user gave a TARGET DESCRIPTION, it is ground truth: build the detectors around it, never replace it with your own idea.
- If Intelligence Hub content is present, turn its concrete recommendations (segments, roles, keywords, signals) into detectors or into the queries/titles of detectors — that is how market intelligence becomes leads.
- Copying a PROVEN RECIPE (listed at the end) is encouraged; keep its placeholders as-is, they are filled in code.
- Apollo technology uids: lowercase, spaces and dots as underscores (salesforce, hubspot, google_analytics, wordpress_org, shopify, zendesk, intercom, mailchimp, stripe, aws, microsoft_dynamics, sap, oracle, zoho_crm, pipedrive, whatsapp_business).
- Job titles and decision_maker_titles in English (Apollo). Everything the seller reads (hypothesis, name, rationale) in neutral Latin-American Spanish (tuteo).
- You may use web_search (max 2) ONLY to understand the seller when the context is thin — scope it to their website/LinkedIn.

Respond with ONLY valid JSON (no markdown fences, no prose) with this exact shape:
${PLAN_JSON_SPEC}`;

// El análisis de mercado confirmado trae el catálogo de señales: el plan deja
// de ser "5-10 ideas de la IA" y pasa a ser un detector por señal confirmada
// (decisión del dueño, 2026-09-23). Lo que el modelo no cubra lo cubre
// coverSignals() en código.
function signalsRule(signals: AnalysisSignal[]): string {
  if (!signals.length) return "";
  return `\n\n=== MANDATORY: ONE DETECTOR PER CONFIRMED SIGNAL ===
The seller confirmed a market analysis with ${signals.length} buying signals (numbered in the MARKET ANALYSIS block, 1-based there; use 0-based signal_index here).
- Create EXACTLY one detector per signal, in the same order, each with "signal_index" set to that signal's 0-based index. This overrides the "5 to 10 detectors" rule.
- Name each detector after its signal (≤ 60 chars, Spanish). The rationale explains why this observable fact predicts a purchase.
- Pick the best AVAILABLE method for each signal; the "suggested method" is only a hint. If two signals would return the same companies with the same method, still keep both but make their configs hunt different facts.
- You may add at most 2 extra detectors WITHOUT signal_index only if they find companies like the "model companies" that no signal covers.`;
}

export async function generatePlan(opts: {
  engine: Engine;
  ctx: SellerContext;
  hubText: string;
  customPrompt: string;
  availability: Availability;
  signals?: AnalysisSignal[];
  logPrefix?: string;
}): Promise<{ plan: NormalizedPlan; countries: string[]; filledSignals: number[] }> {
  const signals = opts.signals || [];
  const user =
    opts.ctx.text +
    (opts.hubText ? "\n\n" + opts.hubText : "") +
    signalsRule(signals) +
    (opts.customPrompt ? `\n\n=== TARGET DESCRIPTION (from the seller — ground truth) ===\n${opts.customPrompt}` : "") +
    availabilityBlock(opts.availability, opts.ctx.text + " " + (opts.customPrompt || "")) +
    `\n\nTarget countries from the context: ${opts.ctx.targets.countries.join(", ") || "(none declared — infer from the seller's country)"}.` +
    `\nToday is ${new Date().toISOString().slice(0, 10)}. Return the JSON now.`;
  const res = await callLLM({
    engine: opts.engine,
    system: PLAN_SYSTEM,
    user,
    maxTokens: 7000,
    webSearch: 2,
    usageLabel: "plan",
    claudeWebSearchTool: "web_search_20260209",
    timeoutMs: 120_000,
    retries: 1,
    logPrefix: opts.logPrefix || "[radar-plan]",
  });
  const plan = normalizePlan(parseLlmJson(res.text));
  if (!plan.detectors.length && !signals.length) throw new Error("El modelo no devolvió ningún detector válido.");
  // Solo se aceptan los kinds disponibles: el prompt lo pide, el código lo garantiza.
  plan.detectors = plan.detectors.filter((d) => kindAvailable(d.kind, opts.availability));
  const override = canonicalCountries(plan.countries_override);
  const countries = opts.customPrompt && override.length ? override : opts.ctx.targets.countries;
  // Un detector por señal confirmada: si el modelo dejó alguna sin cubrir (o
  // la cubrió con un método no disponible), la cubre una búsqueda de noticias.
  // Un índice repetido cuenta una sola vez; un detector por señal, no dos.
  const seen = new Set<number>();
  plan.detectors = plan.detectors.filter((d) => {
    if (typeof d.signal_index !== "number") return true;
    if (d.signal_index >= signals.length || seen.has(d.signal_index)) { delete d.signal_index; return true; }
    seen.add(d.signal_index);
    return true;
  });
  const covered = coverSignals(plan.detectors, signals, countries);
  plan.detectors = covered.detectors.map((d) => fillDetectorPlaceholders(d, countries, opts.ctx.targets.industries));
  if (!plan.detectors.length) throw new Error("Ningún detector propuesto puede correr con las integraciones disponibles.");
  if (covered.filled.length) console.warn(`${opts.logPrefix || "[radar-plan]"} señales cubiertas en código: ${covered.filled.join(", ")}`);
  return { plan, countries, filledSignals: covered.filled };
}

const DETECTOR_SYSTEM = `You translate a seller's plain-language description of a buying signal into ONE detector config for a B2B signal engine. Respond with ONLY valid JSON for a SINGLE detector (NOT the plan wrapper with "hypothesis" and "detectors" shown below; that spec is only the reference for the fields): { "kind": "<kind>", "name": "...", "rationale": "...", "weight": 0-100, "cadence_hours": n, "decision_maker_titles": [...], "config": { ... } } following CONFIG BY KIND exactly for the requested kind. name and rationale in neutral Latin-American Spanish; titles in English. If the description cannot be expressed with that kind, still return the closest valid config for it.

${PLAN_JSON_SPEC}`;

export async function detectorFromText(opts: {
  engine: Engine; ctx: SellerContext; kind: DetectorKind; description: string; logPrefix?: string;
}): Promise<NormalizedDetector> {
  const user = opts.ctx.text +
    `\n\n=== REQUESTED KIND ===\n${opts.kind}` +
    `\n\n=== SELLER'S DESCRIPTION OF THE SIGNAL ===\n${opts.description}` +
    `\n\nTarget countries: ${opts.ctx.targets.countries.join(", ") || "(from context)"}. Return the JSON now.`;
  const res = await callLLM({
    engine: opts.engine, system: DETECTOR_SYSTEM, user, maxTokens: 2500, usageLabel: "add_detector",
    timeoutMs: 90_000, retries: 1, logPrefix: opts.logPrefix || "[radar-plan]",
  });
  // El kind lo eligió el usuario; detectorFromReply acepta la forma de plan
  // ({ detectors: [...] }) que el modelo devuelve a menudo por PLAN_JSON_SPEC.
  const d = detectorFromReply(parseLlmJson(res.text), opts.kind, opts.description);
  if (!d) throw new Error("No se pudo convertir la descripción en un detector válido de ese tipo.");
  return fillDetectorPlaceholders(d, opts.ctx.targets.countries, opts.ctx.targets.industries);
}

const HUB_SYSTEM = `You maintain the plan of buying-signal detectors of a B2B seller. Their Intelligence Hub just published new market intelligence. Propose 0 to 3 ADDITIONAL detectors that turn the NEW, concrete facts in the Hub (a segment now buying, a role being hired, a regulation with a deadline, a competitor's stumble, a technology wave) into ways of finding companies that need the seller now. Do NOT repeat what the existing detectors already cover; if the Hub adds nothing actionable, return an empty list — that is a valid, honest answer.

Respond with ONLY valid JSON: { "detectors": [ { "kind": "...", "name": "...", "rationale": "... (mention the Hub insight it comes from)", "weight": 0-100, "cadence_hours": n, "decision_maker_titles": [...], "config": { ... } } ] } following CONFIG BY KIND exactly. Names and rationales in neutral Latin-American Spanish; titles in English.

${PLAN_JSON_SPEC}`;

export async function detectorsFromHub(opts: {
  engine: Engine; ctx: SellerContext; hubText: string; existing: { kind: string; name: string }[];
  availability: Availability; logPrefix?: string;
}): Promise<NormalizedDetector[]> {
  const user = opts.ctx.text + "\n\n" + opts.hubText +
    `\n\n=== EXISTING DETECTORS (do not duplicate) ===\n` +
    opts.existing.map((d) => `- [${d.kind}] ${d.name}`).join("\n") +
    availabilityBlock(opts.availability, opts.ctx.text) +
    `\n\nTarget countries: ${opts.ctx.targets.countries.join(", ") || "(from context)"}. Return the JSON now.`;
  const res = await callLLM({
    engine: opts.engine, system: HUB_SYSTEM, user, maxTokens: 3500, usageLabel: "hub_replan",
    timeoutMs: 90_000, retries: 1, logPrefix: opts.logPrefix || "[radar-monitor]",
  });
  const plan = normalizePlan(parseLlmJson(res.text));
  const names = new Set(opts.existing.map((d) => (d.kind + "|" + d.name).toLowerCase()));
  return plan.detectors
    .filter((d) => kindAvailable(d.kind, opts.availability))
    .filter((d) => !names.has((d.kind + "|" + d.name).toLowerCase()))
    .slice(0, 3)
    .map((d) => fillDetectorPlaceholders(d, opts.ctx.targets.countries, opts.ctx.targets.industries));
}
