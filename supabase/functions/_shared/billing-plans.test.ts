// deno test supabase/functions/_shared/billing-plans.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { GROWTH, PLAN_MONTHLY_CREDITS, STRIPE_IDS, planForPrice, planForSubscription, plansForUsers } from "./billing-plans.ts";

// deno-lint-ignore no-explicit-any
function fakeSupa(tables: Record<string, { data?: any[]; error?: { message: string } }>) {
  return {
    from(table: string) {
      return {
        select() { return this; },
        in() { return Promise.resolve(tables[table] ?? { data: [] }); },
      };
    },
  };
}

Deno.test("plansForUsers: como current_plan(), una cuenta ilimitada es growth", async () => {
  const supa = fakeSupa({
    subscriptions: { data: [
      { user_id: "a", plan: "starter", status: "active" },
      { user_id: "b", plan: "starter", status: "canceled" },
      { user_id: "d", plan: "starter", status: "active" },
    ] },
    user_credits: { data: [
      { user_id: "c", unlimited: true },
      { user_id: "d", unlimited: true },
      { user_id: "e", unlimited: false },
    ] },
  });
  const plans = await plansForUsers(supa, ["a", "b", "c", "d", "e"]);
  assertEquals(Object.fromEntries(plans), { a: "starter", b: "free", c: "growth", d: "growth", e: "free" });
});

Deno.test("plansForUsers: sin user_credits legible se queda con la suscripción", async () => {
  const supa = fakeSupa({
    subscriptions: { data: [{ user_id: "a", plan: "growth", status: "active" }] },
    user_credits: { error: { message: "boom" } },
  });
  const plans = await plansForUsers(supa, ["a", "b"]);
  assertEquals(Object.fromEntries(plans), { a: "growth", b: "free" });
});

Deno.test("planForPrice: cada precio de Stripe es de su plan", () => {
  assertEquals(planForPrice(STRIPE_IDS.growth_price.month), "growth");
  assertEquals(planForPrice(STRIPE_IDS.growth_price.year), "growth");
  assertEquals(planForPrice(STRIPE_IDS.starter_price.month), "starter");
  assertEquals(planForPrice(STRIPE_IDS.starter_price.year), "starter");
  assertEquals(planForPrice("price_de_otro_negocio"), null);
  assertEquals(planForPrice("price_override", { starter: ["price_override"] }), "starter");
  assertEquals(planForPrice(undefined), null);
});

Deno.test("planForSubscription: por precio, luego metadata, y Starter ante la duda", () => {
  const sub = (price: string, plan?: string) => ({ items: { data: [{ price: { id: price } }] }, metadata: plan ? { plan } : {} });
  assertEquals(planForSubscription(sub(STRIPE_IDS.growth_price.year)), "growth");
  assertEquals(planForSubscription(sub(STRIPE_IDS.starter_price.month, "growth")), "starter");
  assertEquals(planForSubscription(sub("price_x", "growth")), "growth");
  assertEquals(planForSubscription(sub("price_x")), "starter");
  assertEquals(planForSubscription({}), "starter");
});

Deno.test("Growth: 5,000 créditos, 297 USD/mes y 2,844 USD/año", () => {
  assertEquals(PLAN_MONTHLY_CREDITS.growth, 5000);
  assertEquals(PLAN_MONTHLY_CREDITS.starter, 1500);
  assertEquals(GROWTH.price_cents, { month: 29700, year: 284400 });
});
