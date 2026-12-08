/**
 * radar-plan — Supabase Edge Function
 *
 * El PLAN DE SEÑALES del Radar: qué detectores corren para este vendedor.
 *
 *   POST { action: "generate", custom_prompt?, engine? }
 *        Lee el contexto de la empresa + el Intelligence Hub, pide a la IA un
 *        plan (5-10 detectores, cada uno una metodología distinta), lo valida
 *        en código (_shared/radar-plan.ts) y lo guarda. Reemplaza los
 *        detectores de origen 'ai' y 'hub'; los que el usuario creó a mano
 *        ('user') se conservan. Países = los del contexto, salvo que el
 *        prompt nombre otros. Primer plan gratis; después RADAR_PLAN_COST.
 *   POST { action: "activate" }     → status active (plan aprobado) y el
 *        contexto recibe las señales del plan como disparadores sugeridos
 *        (sync_context). NO programa corridas: el Radar es a pedido.
 *   POST { action: "pause" }
 *   POST { action: "run_now", quote? } → «Buscar empresas nuevas»: cobra
 *        una vuelta por detector encendido (radarScanCost) y los programa
 *        para ya; el cliente luego llama a radar-monitor en bucle y el cron
 *        termina lo que quede si cierra la pestaña. Con quote: solo el costo.
 *   POST { action: "add_detector", kind, description }
 *        La IA traduce la descripción a la config del kind elegido
 *        (RADAR_DETECTOR_COST créditos). Origen 'user'.
 *   POST { action: "recipes" }      → la biblioteca de detectores listos
 *        (_shared/radar-recipes.ts) con su disponibilidad para esta cuenta y
 *        cuáles ya están en el plan.
 *   POST { action: "add_recipe", recipe_id }
 *        Agrega una receta tal cual (sin IA, sin costo extra: el monitoreo
 *        se cobra como cualquier detector). Las consultas se rellenan con los
 *        países del plan y la industria del ICP. Origen 'user'.
 *   POST { action: "champion_detector", enabled?, config? }
 *        Crea (si falta) o actualiza el detector `champion_moves` del plan:
 *        el seguimiento de champions de la pestaña Champions. Sin IA ni
 *        costo extra (el monitoreo se cobra como un detector de personas;
 *        cada chequeo con la key compartida, aparte). Origen 'user'.
 *   POST { action: "sync_context" } → recalcula
 *        intel_hub_intake.radar_suggested_triggers desde el plan. Si
 *        icp_buying_triggers está vacío lo rellena; si el usuario ya
 *        escribió algo, nunca lo pisa.
 *   POST { action: "refresh_from_hub" } → si el Hub publicó algo más nuevo
 *        que hub_synced_at, pide 0-3 detectores adicionales (origen 'hub').
 *
 * Auth: Bearer <user JWT>. Engine: preferencia "radar" (llm.ts).
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import { engineForUser, withLlmContext } from "../_shared/llm.ts";
import { oauthAvailable, platformKey, resolveApolloAuth } from "../_shared/apollo-auth.ts";
import { analysisSignals, loadHubDigest, loadMarketAnalysis, loadSellerContext } from "../_shared/radar-context.ts";
import { KIND_META, isDetectorKind, isPlannerKind, maxCompaniesOf, normalizeConfig, normalizeDetector, reachForDealSize, type DetectorKind } from "../_shared/radar-plan.ts";
import {
  detectorFromText, detectorsFromHub, generatePlan, kindAvailable, type Availability,
} from "../_shared/radar-planner.ts";
import { CREDIT_COSTS, radarScanCost } from "../_shared/credit-costs.ts";
import { PLAN_LIMITS, planForUser } from "../_shared/billing-plans.ts";
import { RADAR_RECIPES, RECIPE_CATEGORIES, buildRecipeDetector, recipeById } from "../_shared/radar-recipes.ts";
import { canonicalCountries } from "../_shared/radar-geo.ts";
import { TECH_GROUPS, TECH_RULES, techLabel } from "../_shared/site-probe.ts";
import { registryAvailableFor } from "../_shared/registry-fetch.ts";
import { refundCredits, reserveCredits, settleReservation } from "../_shared/credits.ts";

// Keep in sync with js/credit-costs.js (radar_plan / radar_detector_custom).
const RADAR_PLAN_COST = CREDIT_COSTS.radar_plan;            // _shared/credit-costs.ts
const RADAR_DETECTOR_COST = CREDIT_COSTS.radar_detector_custom;

// deno-lint-ignore no-explicit-any
type Json = any;

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...extra } });
}

/** Qué integraciones tiene esta cuenta hoy: decide qué kinds puede proponer el plan. */
export async function availabilityFor(supa: Json, userId: string): Promise<Availability> {
  let apolloUser = false;
  let apollo = !!platformKey();
  try {
    const auth = await resolveApolloAuth(supa, userId);
    apollo = true;
    apolloUser = auth.mode !== "platform";
  } catch { /* sin Apollo: los detectores por API quedan 'unavailable' */ }
  return {
    llm_web: true,
    apollo,
    apollo_user: apolloUser,
    places: !!Deno.env.get("GOOGLE_PLACES_API_KEY"),
    probe: true,
    registry: registryAvailableFor(await planCountries(supa, userId)),
  };
}

/** Países del plan (o del contexto si todavía no hay plan): deciden si hay registro público. */
async function planCountries(supa: Json, userId: string): Promise<string[]> {
  const { data: plan } = await supa.from("radar_plans").select("countries").eq("user_id", userId).maybeSingle();
  if (Array.isArray(plan?.countries) && plan.countries.length) return plan.countries;
  const { data: intake } = await supa.from("intel_hub_intake").select("icp_countries").eq("user_id", userId).maybeSingle();
  return canonicalCountries(Array.isArray(intake?.icp_countries) ? intake.icp_countries : []);
}

function unavailableReason(kind: DetectorKind, av: Availability): string {
  const missing = KIND_META[kind].requires.filter((r) => !av[r]);
  const label: Record<string, string> = {
    apollo: "Apollo (APOLLO_API_KEY o cuenta conectada)",
    apollo_user: oauthAvailable() ? "tu propia cuenta de Apollo con Website Visitors (conéctala en Campañas → Email)" : "tu propia cuenta de Apollo (OAuth de Apollo no configurado en la plataforma)",
    places: "Google Places (GOOGLE_PLACES_API_KEY)",
    llm_web: "un motor de IA con búsqueda web",
    probe: "sondeo web",
    registry: "un país del plan con registro público conectado (Brasil con CNPJA_API_KEY, México con INEGI_DENUE_TOKEN, o Colombia)",
  };
  return "Necesita " + missing.map((m) => label[m] || m).join(" y ");
}

async function ensurePlan(supa: Json, userId: string): Promise<Json> {
  const { data } = await supa.from("radar_plans").select("*").eq("user_id", userId).maybeSingle();
  if (data) return data;
  const { data: created, error } = await supa.from("radar_plans").insert({ user_id: userId }).select("*").single();
  if (error) throw new Error(error.message);
  return created;
}

async function syncContext(supa: Json, userId: string): Promise<{ suggested: string[]; filled: boolean }> {
  const { data: dets } = await supa.from("radar_detectors")
    .select("name, rationale, enabled, status").eq("user_id", userId).order("weight", { ascending: false });
  const suggested: string[] = [];
  for (const d of (Array.isArray(dets) ? dets : [])) {
    if (!d.enabled) continue;
    const line = String(d.rationale || "").trim() ? `${d.name}: ${String(d.rationale).trim()}` : String(d.name || "").trim();
    if (line && !suggested.includes(line)) suggested.push(line.slice(0, 300));
    if (suggested.length >= 12) break;
  }
  const { data: intake } = await supa.from("intel_hub_intake").select("icp_buying_triggers").eq("user_id", userId).maybeSingle();
  const patch: Json = { radar_suggested_triggers: suggested };
  let filled = false;
  // Solo se rellena un hueco: un valor escrito por el usuario nunca se pisa.
  if (intake && !String(intake.icp_buying_triggers || "").trim() && suggested.length) {
    patch.icp_buying_triggers = suggested.map((s) => "• " + s).join("\n");
    filled = true;
  }
  if (intake) await supa.from("intel_hub_intake").update(patch).eq("user_id", userId);
  return { suggested, filled };
}

async function insertDetectors(supa: Json, userId: string, planId: string, list: Json[], origin: "ai" | "hub" | "user", av: Availability) {
  const rows = list.map((d) => {
    const ok = kindAvailable(d.kind, av);
    return {
      user_id: userId,
      plan_id: planId,
      kind: d.kind,
      name: d.name,
      rationale: d.rationale,
      origin,
      config: { ...d.config, decision_maker_titles: d.decision_maker_titles },
      weight: d.weight,
      cadence_hours: d.cadence_hours,
      enabled: ok,
      status: ok ? "idle" : "unavailable",
      last_error: ok ? null : unavailableReason(d.kind, av),
      // Radar a pedido (2026-12-08): nada corre hasta «Buscar empresas nuevas».
      next_run_at: null,
    };
  });
  if (!rows.length) return [];
  const { data, error } = await supa.from("radar_detectors").insert(rows).select("*");
  if (error) throw new Error(error.message);
  return data || [];
}


Deno.serve(withLlmContext(async (req: Request) => {
  const h = corsHeaders(req.headers.get("Origin") ?? "*");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, h);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: { user }, error: authErr } = await createClient(SUPABASE_URL, ANON_KEY).auth.getUser(token);
  if (authErr || !user) return json({ error: "Unauthorized" }, 401, h);
  const supa = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  let body: Json = {};
  try { body = await req.json(); } catch { /* vacío */ }
  const action = String(body?.action || "");

  try {
    const plan = await ensurePlan(supa, user.id);

    if (action === "generate") {
      // El plan se diseña SOBRE el análisis de mercado confirmado (2026-09-23):
      // sin él, el Radar no tiene de dónde sacar las señales. js/context-gate.js
      // ya bloquea la página; esto lo garantiza en el servidor.
      const analysis = await loadMarketAnalysis(supa, user.id);
      if (!analysis.confirmed) {
        return json({
          error: "market_analysis_required",
          message: analysis.content
            ? "Confirma tu análisis de mercado en el Intelligence Hub antes de diseñar el plan."
            : "Primero genera y confirma tu análisis de mercado en el Intelligence Hub.",
        }, 409, h);
      }
      const customPrompt = String(body.custom_prompt || "").trim().slice(0, 2000);
      const { count } = await supa.from("radar_detectors").select("id", { count: "exact", head: true }).eq("user_id", user.id);
      const firstTime = !plan.generated_at && !(count || 0);
      const cost = firstTime ? 0 : RADAR_PLAN_COST;
      // Reserva atómica ANTES del trabajo. Antes se cobraba al final: si el
      // saldo cambió mientras tanto, el plan ya estaba reemplazado y el
      // usuario veía un 402 con el producto entregado. Si la IA falla, se
      // devuelve (_shared/credits.ts).
      if (cost && !(await reserveCredits(supa, user.id, cost))) {
        const { data: c } = await supa.from("user_credits").select("balance").eq("user_id", user.id).maybeSingle();
        return json({ error: "insufficient_credits", balance: c?.balance ?? 0, cost }, 402, h);
      }
      const engine = await engineForUser(supa, user.id, "radar", body.engine);
      const [ctx, hub, av] = await Promise.all([
        loadSellerContext(supa, user.id),
        loadHubDigest(supa, user.id),
        availabilityFor(supa, user.id),
      ]);
      let generated: Awaited<ReturnType<typeof generatePlan>>["plan"], countries: string[], filledSignals: number[];
      try {
        ({ plan: generated, countries, filledSignals } = await generatePlan({
          engine, ctx, hubText: hub.text, customPrompt, availability: av,
          signals: analysisSignals(analysis.content), logPrefix: "[radar-plan]",
        }));
      } catch (e) {
        if (cost) await refundCredits(supa, user.id, cost, "radar_plan_refund");
        throw e;
      }
      // Alcance por defecto según el ticket (el usuario lo cambia con "Alcance").
      const reach = reachForDealSize(ctx.intake?.commercial_deal_size);
      for (const d of generated.detectors) {
        if (d.config.max_companies === undefined) d.config.max_companies = reach;
      }
      // Reemplaza lo que propuso la IA / el Hub; lo del usuario se queda.
      await supa.from("radar_detectors").delete().eq("plan_id", plan.id).in("origin", ["ai", "hub"]);
      const detectors = await insertDetectors(supa, user.id, plan.id, generated.detectors, "ai", av);
      const now = new Date().toISOString();
      const { data: saved, error: upErr } = await supa.from("radar_plans").update({
        hypothesis: generated.hypothesis,
        custom_prompt: customPrompt || null,
        countries,
        context_hash: ctx.hash,
        hub_synced_at: hub.newestAt ? now : plan.hub_synced_at,
        hub_report_keys: hub.keys,
        generated_at: now,
        last_error: null,
      }).eq("id", plan.id).select("*").single();
      if (upErr) throw new Error(upErr.message);
      if (cost) await settleReservation(supa, user.id, cost, cost, "radar_plan");
      return json({
        status: "ok", plan: saved, detectors, credits_charged: cost, availability: av,
        reach, signals_covered_in_code: filledSignals,
      }, 200, h);
    }

    if (action === "activate") {
      const { data: dets } = await supa.from("radar_detectors").select("id, status").eq("plan_id", plan.id);
      if (!Array.isArray(dets) || !dets.length) return json({ error: "El plan no tiene detectores. Genera el plan primero." }, 400, h);
      const now = new Date().toISOString();
      // Aprobar el plan ya no programa corridas (2026-12-08): el Radar busca
      // solo cuando el usuario pulsa «Buscar empresas nuevas» (run_now).
      await supa.from("radar_detectors").update({ status: "idle", last_error: null })
        .eq("plan_id", plan.id).eq("enabled", true).neq("status", "unavailable");
      const { data: saved, error } = await supa.from("radar_plans")
        .update({ status: "active", approved_at: now, last_error: null }).eq("id", plan.id).select("*").single();
      if (error) throw new Error(error.message);
      const sync = await syncContext(supa, user.id);
      return json({ status: "ok", plan: saved, context: sync }, 200, h);
    }

    if (action === "pause") {
      const { data: saved, error } = await supa.from("radar_plans").update({ status: "paused" }).eq("id", plan.id).select("*").single();
      if (error) throw new Error(error.message);
      return json({ status: "ok", plan: saved }, 200, h);
    }

    if (action === "run_now") {
      // Radar a pedido (2026-12-08, decisión del dueño): una vuelta de cada
      // detector encendido por clic, cobrada ANTES de correr según
      // radarScanCost. Con { quote: true } solo devuelve el costo (la UI lo
      // muestra antes de confirmar). Un detector que todavía tiene su vuelta
      // en curso (next_run_at puesto) no se vuelve a cobrar ni a programar.
      const { data: dets } = await supa.from("radar_detectors")
        .select("id, kind, config, next_run_at, billed_until")
        .eq("plan_id", plan.id).eq("enabled", true).neq("status", "unavailable");
      const list = (dets ?? []) as Array<{ id: string; kind: DetectorKind; config: Json; next_run_at: string | null; billed_until: string | null }>;
      if (!list.length) return json({ error: "No hay detectores encendidos. Enciende al menos uno en el plan." }, 400, h);
      const tier = await planForUser(supa, user.id);
      const limit = PLAN_LIMITS[tier].radar_active_detectors;
      if (list.length > limit) {
        return json({
          error: "too_many_detectors",
          message: `Tu plan permite buscar con ${limit} detectores a la vez y tienes ${list.length} encendidos. Apaga algunos${tier === "free" ? " o activa el plan Starter" : ""} y vuelve a buscar.`,
        }, 400, h);
      }
      const nowMs = Date.now();
      const toRun = list.filter((d) => !d.next_run_at);
      const inProgress = list.length - toRun.length;
      // Un detector que ya pagó su período de 30 días con el cobro anterior
      // (billed_until a futuro) corre sin costo hasta que venza.
      const perDet = toRun.map((d) => ({
        id: d.id,
        cost: d.billed_until && Date.parse(d.billed_until) > nowMs ? 0 : radarScanCost(d.kind, maxCompaniesOf(d.config)),
      }));
      let cost = perDet.reduce((a, d) => a + d.cost, 0);
      // Prueba gratis: la primera búsqueda de una cuenta free no cuesta (una
      // sola fila radar_detector_trial por cuenta, índice único parcial).
      let trial = false;
      if (cost > 0 && tier === "free") {
        const { count: used } = await supa.from("credit_transactions")
          .select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("reason", "radar_detector_trial");
        trial = (used ?? 1) === 0;
      }
      if (trial) cost = 0;
      if (body.quote) {
        return json({ status: "ok", cost, detectors: toRun.length, in_progress: inProgress, trial }, 200, h);
      }
      if (!toRun.length) return json({ status: "ok", scheduled: 0, in_progress: inProgress, credits_charged: 0 }, 200, h);

      if (trial) {
        const { error: trialErr } = await supa.from("credit_transactions")
          .insert({ user_id: user.id, delta: 0, reason: "radar_detector_trial", section_key: String(plan.id) });
        if (trialErr) return json({ error: "No se pudo usar la búsqueda gratis. Vuelve a intentarlo." }, 409, h);
      } else if (cost > 0) {
        const { data: spent, error: spendErr } = await supa.rpc("spend_credits", { p_user_id: user.id, p_amount: cost });
        if (spendErr || spent === null || spent === undefined) {
          const { data: c } = await supa.from("user_credits").select("balance").eq("user_id", user.id).maybeSingle();
          return json({ error: "insufficient_credits", cost, balance: c?.balance ?? 0 }, 402, h);
        }
        await supa.from("credit_transactions").insert({ user_id: user.id, delta: -cost, reason: "radar_scan", section_key: String(plan.id) });
      }
      const now = new Date(nowMs).toISOString();
      await supa.from("radar_detectors")
        .update({ next_run_at: now, cursor: {}, status: "idle", last_error: null })
        .in("id", toRun.map((d) => d.id)).is("next_run_at", null);
      if (plan.status !== "active") {
        await supa.from("radar_plans").update({ status: "active", approved_at: plan.approved_at || now }).eq("id", plan.id);
      }
      return json({ status: "ok", scheduled: toRun.length, in_progress: inProgress, credits_charged: cost, trial }, 200, h);
    }

    if (action === "add_detector") {
      const kind = body.kind;
      const description = String(body.description || "").trim().slice(0, 1500);
      if (!isDetectorKind(kind) || !isPlannerKind(kind)) return json({ error: "Tipo de detector desconocido." }, 400, h);
      if (!description) return json({ error: "Describe la señal que quieres detectar." }, 400, h);
      const av = await availabilityFor(supa, user.id);
      if (!kindAvailable(kind, av)) return json({ error: unavailableReason(kind, av) }, 400, h);
      if (!(await reserveCredits(supa, user.id, RADAR_DETECTOR_COST))) {
        const { data: c } = await supa.from("user_credits").select("balance").eq("user_id", user.id).maybeSingle();
        return json({ error: "insufficient_credits", balance: c?.balance ?? 0, cost: RADAR_DETECTOR_COST }, 402, h);
      }
      const engine = await engineForUser(supa, user.id, "radar", body.engine);
      const ctx = await loadSellerContext(supa, user.id);
      let det: Awaited<ReturnType<typeof detectorFromText>>;
      try {
        det = await detectorFromText({ engine, ctx, kind, description, logPrefix: "[radar-plan]" });
      } catch (e) {
        await refundCredits(supa, user.id, RADAR_DETECTOR_COST, "radar_detector_custom_refund");
        throw e;
      }
      if (String(body.name || "").trim()) det.name = String(body.name).trim().slice(0, 90);
      const [row] = await insertDetectors(supa, user.id, plan.id, [det], "user", av);
      await settleReservation(supa, user.id, RADAR_DETECTOR_COST, RADAR_DETECTOR_COST, "radar_detector_custom");
      await syncContext(supa, user.id).catch(() => {});
      return json({ status: "ok", detector: row, credits_charged: RADAR_DETECTOR_COST }, 200, h);
    }

    if (action === "recipes") {
      const [av, { data: dets }] = await Promise.all([
        availabilityFor(supa, user.id),
        supa.from("radar_detectors").select("id, config").eq("user_id", user.id),
      ]);
      const added: Record<string, string> = {};
      for (const d of (Array.isArray(dets) ? dets : []) as Array<{ id: string; config: Json }>) {
        const rid = d?.config?.recipe_id;
        if (typeof rid === "string") added[rid] = d.id;
      }
      return json({
        status: "ok",
        categories: RECIPE_CATEGORIES,
        // Etiquetas de las huellas del sondeo para que la tarjeta del detector diga
        // "sin Plataforma de WhatsApp" y no "sin any_whatsapp_platform".
        probe_labels: Object.fromEntries([...TECH_RULES.map((r) => r.key), ...Object.keys(TECH_GROUPS)].map((k) => [k, techLabel(k)])),
        recipes: RADAR_RECIPES.map((r) => ({
          id: r.id, category: r.category, kind: r.kind, name: r.name, for_who: r.for_who, rationale: r.rationale,
          available: kindAvailable(r.kind, av),
          unavailable_reason: kindAvailable(r.kind, av) ? "" : unavailableReason(r.kind, av),
          added_detector_id: added[r.id] || null,
        })),
      }, 200, h);
    }

    if (action === "add_recipe") {
      const recipe = recipeById(body.recipe_id);
      if (!recipe) return json({ error: "Esa receta no existe." }, 400, h);
      const { data: same } = await supa.from("radar_detectors").select("id")
        .eq("user_id", user.id).eq("plan_id", plan.id).contains("config", { recipe_id: recipe.id }).limit(1);
      if (Array.isArray(same) && same.length) return json({ error: "Ese detector ya está en tu plan." }, 409, h);
      const [ctx, av] = await Promise.all([loadSellerContext(supa, user.id), availabilityFor(supa, user.id)]);
      if (!kindAvailable(recipe.kind, av)) return json({ error: unavailableReason(recipe.kind, av) }, 400, h);
      const planCountries = canonicalCountries(plan.countries);
      const countries = planCountries.length ? planCountries : ctx.targets.countries;
      const det = buildRecipeDetector(recipe, { countries, industries: ctx.targets.industries });
      if (!det) return json({ error: "La receta no produjo un detector válido." }, 500, h);
      // El plan aún sin generar no tiene países: se fijan los del contexto
      // para que el motor filtre igual que con un plan de la IA.
      if (!planCountries.length && countries.length) await supa.from("radar_plans").update({ countries }).eq("id", plan.id);
      const [row] = await insertDetectors(supa, user.id, plan.id, [det], "user", av);
      await syncContext(supa, user.id).catch(() => {});
      return json({ status: "ok", detector: row }, 200, h);
    }

    if (action === "champion_detector") {
      const { data: rows } = await supa.from("radar_detectors").select("*")
        .eq("user_id", user.id).eq("plan_id", plan.id).eq("kind", "champion_moves").limit(1);
      const existing = Array.isArray(rows) ? rows[0] : null;
      const av = await availabilityFor(supa, user.id);
      if (!existing) {
        if (!kindAvailable("champion_moves", av)) return json({ error: unavailableReason("champion_moves", av) }, 400, h);
        const det = normalizeDetector({
          kind: "champion_moves",
          name: KIND_META.champion_moves.label,
          rationale: "Quien ya te compró o te respondió bien y se cambia de empresa abre la reunión más cálida que existe.",
          weight: 90,
          cadence_hours: KIND_META.champion_moves.defaultCadenceHours,
          config: body.config,
        });
        if (!det) return json({ error: "Configuración inválida." }, 400, h);
        const [row] = await insertDetectors(supa, user.id, plan.id, [det], "user", av);
        return json({ status: "ok", detector: row, plan_status: plan.status }, 200, h);
      }
      const patch: Json = {};
      if (body.config && typeof body.config === "object") {
        patch.config = { ...(existing.config || {}), ...normalizeConfig("champion_moves", { ...(existing.config || {}), ...body.config }) };
      }
      if (typeof body.enabled === "boolean") {
        patch.enabled = body.enabled;
        if (body.enabled) { if (existing.status !== "unavailable") patch.status = "idle"; patch.last_error = null; }
      }
      if (!Object.keys(patch).length) return json({ status: "ok", detector: existing, plan_status: plan.status }, 200, h);
      const { data: saved, error } = await supa.from("radar_detectors").update(patch).eq("id", existing.id).select("*").single();
      if (error) throw new Error(error.message);
      return json({ status: "ok", detector: saved, plan_status: plan.status }, 200, h);
    }

    if (action === "sync_context") {
      const sync = await syncContext(supa, user.id);
      return json({ status: "ok", context: sync }, 200, h);
    }

    if (action === "refresh_from_hub") {
      const hub = await loadHubDigest(supa, user.id);
      const since = plan.hub_synced_at ? Date.parse(plan.hub_synced_at) : 0;
      const newest = hub.newestAt ? Date.parse(hub.newestAt) : 0;
      if (!hub.text || (since && newest <= since)) return json({ status: "ok", added: [], reason: "nothing_new" }, 200, h);
      const engine = await engineForUser(supa, user.id, "radar", body.engine);
      const [ctx, av, { data: existing }] = await Promise.all([
        loadSellerContext(supa, user.id),
        availabilityFor(supa, user.id),
        supa.from("radar_detectors").select("kind, name").eq("plan_id", plan.id),
      ]);
      const extra = await detectorsFromHub({
        engine, ctx, hubText: hub.text, existing: Array.isArray(existing) ? existing : [], availability: av, logPrefix: "[radar-plan]",
      });
      const rows = await insertDetectors(supa, user.id, plan.id, extra, "hub", av);
      await supa.from("radar_plans").update({ hub_synced_at: new Date().toISOString(), hub_report_keys: hub.keys }).eq("id", plan.id);
      if (rows.length) await syncContext(supa, user.id).catch(() => {});
      return json({ status: "ok", added: rows }, 200, h);
    }

    return json({ error: "Acción desconocida." }, 400, h);
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    console.error("[radar-plan]", action, msg);
    return json({ error: msg }, 500, h);
  }
}));
