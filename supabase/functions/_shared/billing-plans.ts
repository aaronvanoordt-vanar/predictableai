/**
 * Planes y paquetes de recarga (docs/PRICING.md). Montos en centavos de USD.
 *
 * Los precios públicos también viven en `landing.html` y en `js/credits.js`
 * (solo para mostrarlos): si cambias un número aquí, cámbialo allá.
 *
 * Plan vigente por usuario: `current_plan()` en Postgres → 'free' | 'starter'
 * | 'growth'. Growth es un plan de software más grande (2026-12-04: 297 USD/mes
 * o 2,844 USD/año, 5,000 créditos/mes; docs/PRICING.md). Los dos se venden por
 * Stripe Checkout; Starter → Growth es la acción `upgrade` de `billing`. El
 * equipo puede seguir activando un plan a mano (provider = 'manual').
 */

export type Plan = "free" | "starter" | "growth";
export type Interval = "month" | "year";

// Objetos creados en la cuenta de Stripe de Vanar LLC (live, 2026-09-23).
// Los IDs no son secretos; los precios del plan se pueden sobrescribir con
// STRIPE_PRICE_STARTER_MONTHLY / _YEARLY. La cuenta también vende otros
// productos de Vanar: stripe-webhook ignora lo que no sea de predictable.ai.
export const STRIPE_IDS = {
  starter_product: "prod_VJX7PvkswZmaAy",
  starter_price: { month: "price_1UIu3908udt2Or8ylLCbEh1R", year: "price_1UIu3F08udt2Or8yCkVs8Ut3" } as Record<Interval, string>,
  // Growth (live, 2026-12-04; lookup keys predictable_growth_monthly / _yearly).
  growth_product: "prod_VkWYJQcB0zHkTT",
  growth_price: { month: "price_1Uj1Vm08udt2Or8y2LeaLMxr", year: "price_1Uj1Vm08udt2Or8ydPN8GUgG" } as Record<Interval, string>,
  topup_product: "prod_VJX7Sop1tyZuUy",
  portal_configuration: "bpc_1UIu5Z08udt2Or8yPrz8NH5C",
} as const;

export const STARTER = {
  name: "predictable.ai Starter",
  monthly_credits: 1500,
  price_cents: { month: 9700, year: 92400 } as Record<Interval, number>,
} as const;

export const GROWTH = {
  name: "predictable.ai Growth",
  monthly_credits: 5000,
  price_cents: { month: 29700, year: 284400 } as Record<Interval, number>,
} as const;

export type PaidPlan = "starter" | "growth";

/** Créditos que trae cada mes un plan pagado. */
export const PLAN_MONTHLY_CREDITS: Record<PaidPlan, number> = {
  starter: STARTER.monthly_credits,
  growth: GROWTH.monthly_credits,
};

/** Plan pagado de un precio de Stripe, o null si no es de predictable.ai. */
export function planForPrice(priceId: unknown, overrides: Partial<Record<PaidPlan, string[]>> = {}): PaidPlan | null {
  if (typeof priceId !== "string" || !priceId) return null;
  const growth = [...Object.values(STRIPE_IDS.growth_price), ...(overrides.growth ?? [])];
  const starter = [...Object.values(STRIPE_IDS.starter_price), ...(overrides.starter ?? [])];
  if (growth.includes(priceId)) return "growth";
  if (starter.includes(priceId)) return "starter";
  return null;
}

/**
 * Plan de una suscripción de Stripe: por el precio de su ítem y, si no se
 * reconoce (un precio de Starter sobrescrito por env), por metadata.plan.
 * Ante la duda, Starter: así era antes de Growth.
 */
// deno-lint-ignore no-explicit-any
export function planForSubscription(sub: any, overrides: Partial<Record<PaidPlan, string[]>> = {}): PaidPlan {
  const byPrice = planForPrice(sub?.items?.data?.[0]?.price?.id, overrides);
  if (byPrice) return byPrice;
  return sub?.metadata?.plan === "growth" ? "growth" : "starter";
}

// Prueba gratis (docs/TRIAL_REVIEW.md, opción B). Todos reciben
// FREE_TRIAL_CREDITS al registrarse, sin vencimiento. Con un email
// corporativo confirmado (uno por dominio) la prueba sube a
// CORPORATE_TRIAL.credits que vencen a los CORPORATE_TRIAL.days días: lo
// concede el RPC `claim_trial_credits` (migración 20261018000001, espejo de
// estos números; lo verifica trial-limits.test.ts).
export const FREE_TRIAL_CREDITS = 100;
export const CORPORATE_TRIAL = { credits: 300, days: 30 } as const;

// Revelados con la key de Apollo de la PLATAFORMA durante la prueba (con el
// Apollo propio no hay tope: lo paga el cliente). Ver _shared/trial-limits.ts.
export const TRIAL_PLATFORM_REVEALS = { email: 25, phone: 0 } as const;

export const TOPUP_PACKS: Record<string, { credits: number; price_cents: number; price_id: string }> = {
  topup_500: { credits: 500, price_cents: 4500, price_id: "price_1UIu4L08udt2Or8yvzmT3DHz" },
  topup_1500: { credits: 1500, price_cents: 12000, price_id: "price_1UIu4N08udt2Or8y5d5flXzV" },
  topup_5000: { credits: 5000, price_cents: 35000, price_id: "price_1UIu4P08udt2Or8ypXrl9Dpx" },
};

/** Límites por plan de lo que corre solo (y nos cuesta aunque nadie entre). */
export const PLAN_LIMITS: Record<Plan, {
  radar_active_detectors: number;
  hub_cadences: string[];        // cadencias del Hub que refresca el cron
  playbook_sweep: boolean;       // tendencias de outbound automáticas
  radar_hub_replan: boolean;     // el Radar se re-planifica solo desde el Hub
}> = {
  free: { radar_active_detectors: 2, hub_cadences: [], playbook_sweep: false, radar_hub_replan: false },
  starter: { radar_active_detectors: 5, hub_cadences: ["weekly", "monthly"], playbook_sweep: true, radar_hub_replan: true },
  growth: { radar_active_detectors: 15, hub_cadences: ["daily", "weekly", "monthly"], playbook_sweep: true, radar_hub_replan: true },
};

export function normalizePlan(p: unknown): Plan {
  return p === "starter" || p === "growth" ? p : "free";
}

// deno-lint-ignore no-explicit-any
export async function planForUser(supa: any, userId: string): Promise<Plan> {
  const { data, error } = await supa.rpc("current_plan", { p_user_id: userId });
  if (error) {
    // La migración aún no está aplicada: no se bloquea a nadie por eso.
    console.warn("[billing] current_plan:", error.message);
    return "starter";
  }
  return normalizePlan(data);
}

/** Plan de muchos usuarios de una vez (para los crons). Mismo criterio que
 *  `current_plan()`: una cuenta ilimitada (`user_credits.unlimited`) es
 *  growth, si no la suscripción vigente, si no free.
 *
 *  Con `{ paidOnly: true }` (crons que gastan IA sin que nadie apriete un
 *  botón: Hub programado, barrido de playbooks; control de costos 2026-12-08)
 *  solo cuenta una suscripción pagada: una cuenta ilimitada (el equipo y los
 *  espacios de cliente que crea) no la tiene, así que queda en free y el
 *  cron no corre para ella. Si la tabla no se puede leer, nadie corre. */
// deno-lint-ignore no-explicit-any
export async function plansForUsers(supa: any, userIds: string[], opts: { paidOnly?: boolean } = {}): Promise<Map<string, Plan>> {
  const out = new Map<string, Plan>();
  for (const id of userIds) out.set(id, "free");
  if (!userIds.length) return out;
  const { data, error } = await supa
    .from("subscriptions")
    .select("user_id, plan, status")
    .in("user_id", userIds);
  if (error) {
    console.warn("[billing] subscriptions:", error.message);
    if (opts.paidOnly) return out;
    for (const id of userIds) out.set(id, "starter");
    return out;
  }
  for (const r of data ?? []) {
    if (["active", "trialing", "past_due"].includes(r.status)) out.set(r.user_id, normalizePlan(r.plan));
  }
  if (opts.paidOnly) return out;
  const { data: credits, error: creditsErr } = await supa
    .from("user_credits")
    .select("user_id, unlimited")
    .in("user_id", userIds);
  if (creditsErr) console.warn("[billing] user_credits:", creditsErr.message);
  for (const r of credits ?? []) {
    if (r.unlimited === true) out.set(r.user_id, "growth");
  }
  return out;
}
