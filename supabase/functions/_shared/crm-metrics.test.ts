// deno test supabase/functions/_shared/crm-metrics.test.ts --allow-read
//
// Fija los cálculos de js/crm-metrics.js (el archivo del navegador, cargado tal
// cual) y los espejos nuevos de CRM Pro entre la migración 20261204163000,
// _shared/crm.ts y js/crm.js.

import { assert, assertEquals } from "jsr:@std/assert@1";
import { ACTIVITY_KINDS, DEAL_TYPES, FORECAST_CATEGORIES, PRIORITIES } from "./crm.ts";

const root = new URL("../../../", import.meta.url);
const read = (p: string) => Deno.readTextFileSync(new URL(p, root));

// deno-lint-ignore no-explicit-any
const win: any = {};
new Function("window", read("js/crm-metrics.js"))(win);
const M = win.CRMMetrics;

const STAGES = [
  { id: "s1", name: "Reunión agendada", kind: "open", probability: 20, position: 1 },
  { id: "s2", name: "Propuesta", kind: "open", probability: 60, position: 2 },
  { id: "w", name: "Ganada", kind: "won", probability: 100, position: 3 },
  { id: "l", name: "Perdida", kind: "lost", probability: 0, position: 4 },
];
const NOW = "2026-12-15T12:00:00Z";
const P = { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z", currency: "USD", now: NOW };

const OPPS = [
  { id: "a", stage_id: "s1", amount: 1000, currency: "USD", created_at: "2026-12-01T00:00:00Z", close_date: "2026-12-20", forecast_category: "pipeline", next_step_at: "2026-12-10", owner_id: "u1", stage_changed_at: "2026-12-01T00:00:00Z" },
  { id: "b", stage_id: "s2", amount: 2000, currency: "USD", probability: 90, created_at: "2026-11-01T00:00:00Z", close_date: "2027-01-05", forecast_category: "commit", owner_id: "u2", next_step: "Enviar contrato", next_step_at: "2026-12-15", stage_changed_at: "2026-12-14T00:00:00Z" },
  { id: "c", stage_id: "s2", amount: 500000, currency: "MXN", created_at: "2026-11-15T00:00:00Z", owner_id: "u1", stage_changed_at: "2026-11-15T00:00:00Z" },
  { id: "d", stage_id: "w", amount: 3000, currency: "USD", created_at: "2026-11-01T00:00:00Z", closed_at: "2026-12-11T00:00:00Z", owner_id: "u1" },
  { id: "e", stage_id: "w", amount: 5000, currency: "USD", created_at: "2026-10-01T00:00:00Z", closed_at: "2026-12-05T00:00:00Z", owner_id: "u2" },
  { id: "f", stage_id: "l", amount: 800, currency: "USD", created_at: "2026-11-20T00:00:00Z", closed_at: "2026-12-02T00:00:00Z", lost_reason: "precio", owner_id: "u1" },
  { id: "g", stage_id: "w", amount: 9000, currency: "USD", created_at: "2026-01-01T00:00:00Z", closed_at: "2026-06-01T00:00:00Z", owner_id: "u1" },
];

Deno.test("probabilidad: propia > etapa; ganada 100, perdida 0", () => {
  assertEquals(M.probability(OPPS[0], STAGES), 20);
  assertEquals(M.probability(OPPS[1], STAGES), 90);
  assertEquals(M.probability(OPPS[3], STAGES), 100);
  assertEquals(M.probability({ stage_id: "l", probability: 50 }, STAGES), 0);
});

Deno.test("summary: montos por moneda, tasa de cierre, ticket, ciclo", () => {
  const s = M.summary(OPPS, STAGES, P);
  assertEquals(s.open_count, 3);
  assertEquals(s.open_amount, 3000); // el MXN no se suma a USD
  assertEquals(s.weighted_amount, 1000 * 0.2 + 2000 * 0.9);
  assertEquals(s.won_count, 2);
  assertEquals(s.won_amount, 8000);
  assertEquals(s.lost_count, 1);
  assertEquals(s.win_rate, 66.7);
  assertEquals(s.avg_deal, 4000);
  assertEquals(s.cycle_days, 53); // mediana de 40 y 65 = 52,5
  assert(s.velocity_month! > 0);
  assertEquals(s.created_count, 1);
});

Deno.test("summary sin cerradas: sin tasa ni velocidad (nunca un 0 inventado)", () => {
  const s = M.summary([OPPS[0]], STAGES, P);
  assertEquals(s.win_rate, null);
  assertEquals(s.avg_deal, null);
  assertEquals(s.velocity_month, null);
});

Deno.test("moneda principal = la de más oportunidades abiertas (nunca compara montos entre monedas)", () => {
  assertEquals(M.primaryCurrency(OPPS, STAGES), "USD"); // 2 abiertas en USD contra 1 de 500.000 MXN
  assertEquals(M.primaryCurrency([OPPS[0], OPPS[2]], STAGES, "MXN"), "MXN"); // empate: la última usada
  assertEquals(M.primaryCurrency([], STAGES, "COP"), "COP");
  assertEquals(M.currencies(OPPS), ["MXN", "USD"]);
});

Deno.test("pronóstico por mes: ganado, commit y pipeline; omitido fuera", () => {
  const f = M.forecast([...OPPS, { id: "h", stage_id: "s1", amount: 77, currency: "USD", close_date: "2026-12-30", forecast_category: "omitted" }], STAGES, { currency: "USD", months: ["2026-12", "2027-01"] });
  assertEquals(f.months[0].won, 8000);
  assertEquals(f.months[0].pipeline, 1000);
  assertEquals(f.months[1].commit, 2000);
  assertEquals(f.months[0].best_case, 0);
});

Deno.test("por responsable y motivos de pérdida", () => {
  const o = M.byOwner(OPPS, STAGES, { ...P, today: "2026-12-15" });
  const u2 = o.find((r: { owner_id: string }) => r.owner_id === "u2");
  assertEquals(u2.won_amount, 5000);
  assertEquals(u2.win_rate, 100);
  const u1 = o.find((r: { owner_id: string }) => r.owner_id === "u1");
  assertEquals(u1.overdue_steps, 1);
  assertEquals(u1.win_rate, 50);
  assertEquals(M.lostReasons(OPPS, STAGES, P), [{ key: "precio", count: 1, share: 100 }]);
});

Deno.test("atención: paso vencido, hoy, sin paso, cierre vencido, estancada", () => {
  const a = M.attention(OPPS, STAGES, { today: "2026-12-15", now: NOW, staleDays: 14 });
  assertEquals(a.overdue_step.map((x: { id: string }) => x.id), ["a"]);
  assertEquals(a.due_today.map((x: { id: string }) => x.id), ["b"]);
  assertEquals(a.no_step.map((x: { id: string }) => x.id), ["c"]);
  assertEquals(a.stale.map((x: { id: string }) => x.id), ["c", "a"]); // 30 y 14 días sin movimiento
  assertEquals(a.past_close.length, 0);
  assertEquals(M.upcomingSteps(OPPS, STAGES, { today: "2026-12-15", days: 7 }).map((x: { id: string }) => x.id), ["a", "b"]);
});

Deno.test("conversión entre etapas con el historial", () => {
  const conv = M.conversion(OPPS, STAGES, [{ opportunity_id: "d", to_stage_id: "s2" }, { opportunity_id: "f", to_stage_id: "s1" }]);
  // Llegan a «Reunión agendada»: a, b, c (abiertas), d, e, g (ganadas) y f (historial) = 7.
  assertEquals(conv.stages[0].reached, 7);
  // A «Propuesta»: b, c, d, e, g = 5.
  assertEquals(conv.stages[1].reached, 5);
  assertEquals(conv.won, 3);
  assertEquals(conv.stages[1].to_next, 60);
});

Deno.test("tendencia mensual y períodos", () => {
  const t = M.trend(OPPS, STAGES, { to: "2026-12-15", months: 2, currency: "USD" });
  assertEquals(t.map((r: { month: string }) => r.month), ["2026-11", "2026-12"]);
  assertEquals(t[1].won_amount, 8000);
  assertEquals(t[0].created, 4); // b, c, d y f
  assertEquals(M.monthKeys("2026-12-15", 3), ["2026-12", "2027-01", "2027-02"]);
});

// ── Espejos de CRM Pro ──────────────────────────────────────────────────────
const SQL = read("supabase/migrations/20261204163000_crm_pro.sql");
const JS = read("js/crm.js");
const sqlList = (col: string) => {
  const m = SQL.match(new RegExp(col + "[^\\n]*CHECK \\(" + col + " IN \\(([^)]*)\\)"));
  assert(m, `no encontré el CHECK de ${col}`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
};
const jsKeys = (name: string) => {
  const i = JS.indexOf("var " + name + " = [");
  assert(i >= 0, `no encontré ${name} en js/crm.js`);
  return [...JS.slice(i, JS.indexOf("];", i)).matchAll(/key: '([a-z_]+)'/g)].map((m) => m[1]);
};

Deno.test("CRM Pro: enums = CHECK de la migración = js/crm.js", () => {
  assertEquals(sqlList("forecast_category"), [...FORECAST_CATEGORIES]);
  assertEquals(sqlList("deal_type"), [...DEAL_TYPES]);
  assertEquals(sqlList("priority"), [...PRIORITIES]);
  assertEquals(sqlList("kind").filter((k) => (ACTIVITY_KINDS as readonly string[]).includes(k)), [...ACTIVITY_KINDS]);
  assertEquals(jsKeys("FORECAST_CATS"), [...FORECAST_CATEGORIES]);
  assertEquals(jsKeys("DEAL_TYPES"), [...DEAL_TYPES]);
  assertEquals(jsKeys("PRIORITIES"), [...PRIORITIES]);
  assertEquals(jsKeys("ACTIVITY_KINDS"), [...ACTIVITY_KINDS]);
  assertEquals([...M.FORECAST_CATEGORIES].sort(), [...FORECAST_CATEGORIES].sort());
});

Deno.test("reuniones conseguidas: leads marcados + cuentas con reunión en el CRM, sin contar dos veces", () => {
  const leads = [{ id: "m1", company_id: "c1" }, { id: "m2", company_id: "c1" }, { id: "m3", company_id: null }];
  const acts = [
    { kind: "meeting", company_id: "c1" }, // ya la cuentan sus leads
    { kind: "meeting", company_id: null, member_id: "m3" }, // lead ya marcado
    { kind: "meeting", company_id: "c2" },
    { kind: "visit", company_id: "c2" }, // misma cuenta
    { kind: "visit", company_id: "c3" },
    { kind: "call", company_id: "c4" }, // una llamada no es reunión
    { kind: "meeting", company_id: null, member_id: null, opportunity_id: "o1" },
  ];
  assertEquals(M.meetingsWon(leads, acts), 6);
  assertEquals(M.meetingsWon([], acts.slice(0, 1)), 1);
  assertEquals(M.meetingsWon([], []), 0);
});

Deno.test("CRM: las políticas de equipo se resuelven una vez por consulta, no por fila", () => {
  const sql = read("supabase/migrations/20261229190000_crm_rls_performance.sql").replace(/--.*$/gm, "");
  const policies = sql.slice(sql.indexOf("ALTER POLICY"));
  assert(!/crm_(manages|is_teammate)\(/.test(policies));
  assert(!/(?<!SELECT )auth\.uid\(\)/.test(policies));
});
