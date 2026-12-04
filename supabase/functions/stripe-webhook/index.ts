/**
 * stripe-webhook — Supabase Edge Function (PÚBLICA: --no-verify-jwt)
 *
 * Stripe la llama sin JWT; se autentica verificando la firma
 * `Stripe-Signature` con STRIPE_WEBHOOK_SECRET sobre el cuerpo crudo. Es el
 * ÚNICO lugar que da créditos pagados o cambia el plan de alguien.
 *
 * Eventos (configurar estos en Stripe → Developers → Webhooks):
 *   checkout.session.completed / checkout.session.async_payment_succeeded
 *       recarga pagada → billing_add_topup (idempotente por sesión).
 *   customer.subscription.created / .updated / .deleted
 *       espejo del estado en `subscriptions`; al cancelarse vence la bolsa.
 *   invoice.paid
 *       alta o renovación del plan → billing_grant_plan_credits (vence lo que
 *       sobró del mes y entra la bolsa nueva del plan: Starter o Growth, por
 *       el precio de la suscripción). También la factura de un cambio de plan
 *       (billing_reason subscription_update) con cobro: es el paso a Growth de
 *       `billing` `upgrade`, que reinicia el ciclo. En el plan anual la factura es
 *       una vez al año: los meses siguientes los entrega el cron
 *       billing-monthly-grants (migración 20260923000007).
 *
 * Idempotencia: cada evt_… se registra en `billing_events`; un reintento de
 * Stripe con el mismo id responde 200 sin volver a aplicarse.
 *
 * CFDI (docs/BILLING_LATAM.md §6.2): con CFDI_MODE = test | live, después de
 * acreditar se encola el cobro en `cfdi_documents` para quien tenga datos
 * fiscales. Encolar nunca condiciona los créditos: si falla, solo se loguea.
 *
 * Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import { PLAN_MONTHLY_CREDITS, TOPUP_PACKS, planForSubscription } from "../_shared/billing-plans.ts";
import { stripeRequest, verifyStripeSignature } from "../_shared/stripe.ts";
import { cfdiMode } from "../_shared/cfdi.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const ENDED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Precios de Starter sobrescritos por env (billing los usa en Checkout). */
function priceOverrides() {
  return {
    starter: [Deno.env.get("STRIPE_PRICE_STARTER_MONTHLY"), Deno.env.get("STRIPE_PRICE_STARTER_YEARLY")]
      .filter((v): v is string => !!v),
  };
}

function toIso(sec: unknown): string | null {
  const n = Number(sec);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

async function userForCustomer(supa: Json, customerId: unknown): Promise<string | null> {
  if (typeof customerId !== "string" || !customerId) return null;
  const { data } = await supa.from("billing_customers")
    .select("user_id").eq("stripe_customer_id", customerId).maybeSingle();
  return data?.user_id ?? null;
}

/** Copia el estado de una suscripción de Stripe a `subscriptions`. */
async function syncSubscription(supa: Json, sub: Json): Promise<string | null> {
  const userId = (sub.metadata?.user_id as string) || await userForCustomer(supa, sub.customer);
  // La cuenta de Stripe (Vanar LLC) también vende otros productos: una
  // suscripción sin usuario de predictable.ai es de otra línea de negocio.
  if (!userId) return null;
  const { data: existing } = await supa.from("subscriptions")
    .select("provider, status, stripe_subscription_id").eq("user_id", userId).maybeSingle();
  if (existing?.provider === "manual" && existing.status === "active") {
    console.warn(`[stripe-webhook] ${userId} tiene un plan manual activo; se ignora ${sub.id}`);
    return null;
  }
  // Una suscripción vieja (ya reemplazada) no pisa a la vigente.
  if (existing?.stripe_subscription_id && existing.stripe_subscription_id !== sub.id &&
      ENDED_STATUSES.has(sub.status) && !ENDED_STATUSES.has(existing.status)) {
    return userId;
  }

  const item = sub.items?.data?.[0] ?? {};
  // Desde la API 2025-03-31 los períodos viven en cada ítem, no en la suscripción.
  const periodStart = sub.current_period_start ?? item.current_period_start;
  const periodEnd = sub.current_period_end ?? item.current_period_end;
  const interval = item.price?.recurring?.interval === "year" ? "year" : "month";
  const plan = planForSubscription(sub, priceOverrides());

  const { error } = await supa.from("subscriptions").upsert({
    user_id: userId,
    plan,
    provider: "stripe",
    status: String(sub.status),
    billing_interval: interval,
    stripe_subscription_id: sub.id,
    current_period_start: toIso(periodStart),
    current_period_end: toIso(periodEnd),
    cancel_at_period_end: !!sub.cancel_at_period_end,
    monthly_credits: PLAN_MONTHLY_CREDITS[plan],
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
  if (error) throw new Error(`subscriptions upsert: ${error.message}`);

  if (ENDED_STATUSES.has(sub.status)) {
    const { error: expErr } = await supa.rpc("billing_expire_plan_credits", { p_user_id: userId, p_ref: sub.id });
    if (expErr) throw new Error(`expire: ${expErr.message}`);
  }
  return userId;
}

/**
 * Encola el CFDI de un cobro ya acreditado. Solo si CFDI_MODE está puesto y el
 * usuario guardó sus datos fiscales; el source_id único evita duplicados.
 * Nunca lanza: los créditos ya se dieron y no dependen de la factura.
 */
async function enqueueCfdi(supa: Json, doc: {
  userId: string; kind: "invoice" | "checkout_session"; sourceId: string;
  description: string; amount: unknown; currency: unknown; livemode: unknown;
}) {
  try {
    if (cfdiMode(Deno.env.get("CFDI_MODE")) === "off") return;
    const amount = Number(doc.amount);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const { data: profile } = await supa.from("billing_fiscal_profiles")
      .select("user_id").eq("user_id", doc.userId).maybeSingle();
    if (!profile) return;
    const { error } = await supa.from("cfdi_documents").upsert({
      user_id: doc.userId,
      source_kind: doc.kind,
      source_id: doc.sourceId,
      description: doc.description,
      amount_cents: Math.round(amount),
      currency: String(doc.currency || "usd").toLowerCase(),
      livemode: !!doc.livemode,
    }, { onConflict: "source_id", ignoreDuplicates: true });
    if (error) console.error("[stripe-webhook] cfdi enqueue:", error.message);
  } catch (e) {
    console.error("[stripe-webhook] cfdi enqueue:", (e as Error).message);
  }
}

async function handleInvoicePaid(supa: Json, invoice: Json) {
  const reason = String(invoice.billing_reason || "");
  // subscription_update solo con cobro: el paso a Growth (`billing` upgrade)
  // reinicia el ciclo y cobra la diferencia. Un cambio sin cobro (crédito a
  // favor) no entrega otra bolsa.
  const planChange = reason === "subscription_update";
  if (reason !== "subscription_create" && reason !== "subscription_cycle" && !planChange) return "ignored";
  if (planChange && !(Number(invoice.amount_paid) > 0)) return "ignored";
  const subId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
  if (typeof subId !== "string" || !subId) return "no_subscription";
  // Facturas de otras líneas de negocio de la cuenta: ni se consultan.
  if (!(await userForCustomer(supa, invoice.customer))) return "not_ours";
  // Sincronizar primero: la factura puede llegar antes que customer.subscription.*.
  const sub = await stripeRequest("GET", `/subscriptions/${subId}`);
  const userId = await syncSubscription(supa, sub);
  if (!userId) return "no_user";
  const plan = planForSubscription(sub, priceOverrides());
  const { error } = await supa.rpc("billing_grant_plan_credits", {
    p_user_id: userId, p_credits: PLAN_MONTHLY_CREDITS[plan], p_ref: String(invoice.id),
  });
  if (error) throw new Error(`grant: ${error.message}`);
  const yearly = (sub as Json).items?.data?.[0]?.price?.recurring?.interval === "year";
  await enqueueCfdi(supa, {
    userId, kind: "invoice", sourceId: String(invoice.id),
    description: `Plan ${plan === "growth" ? "Growth" : "Starter"} de predictable.ai (${yearly ? "anual" : "mensual"})`,
    amount: invoice.amount_paid, currency: invoice.currency, livemode: invoice.livemode,
  });
  return "granted";
}

async function handleCheckoutPaid(supa: Json, session: Json) {
  if (session.mode !== "payment" || session.metadata?.kind !== "topup") return "ignored";
  if (session.payment_status !== "paid") return "unpaid";
  const pack = TOPUP_PACKS[String(session.metadata?.pack || "")];
  const userId = (session.metadata?.user_id as string) || await userForCustomer(supa, session.customer);
  if (!pack || !userId) {
    console.error("[stripe-webhook] recarga sin paquete o usuario:", session.id);
    return "invalid";
  }
  const { error } = await supa.rpc("billing_add_topup", {
    p_user_id: userId, p_credits: pack.credits, p_ref: String(session.id),
  });
  if (error) throw new Error(`topup: ${error.message}`);
  await enqueueCfdi(supa, {
    userId, kind: "checkout_session", sourceId: String(session.id),
    description: `Recarga de ${pack.credits.toLocaleString("en-US")} créditos de predictable.ai`,
    amount: session.amount_total, currency: session.currency, livemode: session.livemode,
  });
  return "credited";
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  if (!secret) {
    console.error("[stripe-webhook] falta STRIPE_WEBHOOK_SECRET");
    return json({ error: "not_configured" }, 500);
  }
  const raw = await req.text();
  if (!(await verifyStripeSignature(raw, req.headers.get("Stripe-Signature"), secret))) {
    return json({ error: "invalid_signature" }, 400);
  }

  let event: Json;
  try { event = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }

  const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  // Reclamar el evento; si ya estaba, es un reintento de algo ya aplicado.
  let claimErr = (await supa.from("billing_events").insert({ id: event.id, type: event.type })).error;
  if (claimErr && (claimErr as Json).code === "23505") {
    // Ya reclamado. Si quedó sin `processed_at` hace más de 10 min es un
    // reclamo huérfano (el isolate murió a mitad, p. ej. esperando a Stripe):
    // se retoma en vez de contestar "duplicado" y perder el pago para siempre.
    // Sin la migración 20260925000001 (columna processed_at) se comporta como antes.
    const { data: prev } = await supa.from("billing_events").select("processed_at, created_at").eq("id", event.id).maybeSingle();
    const stale = !!prev && !prev.processed_at && Date.parse(prev.created_at) < Date.now() - 10 * 60_000;
    if (!stale) return json({ received: true, duplicate: true });
    console.warn(`[stripe-webhook] ${event.id}: reclamo huérfano, se reprocesa`);
    await supa.from("billing_events").delete().eq("id", event.id);
    claimErr = (await supa.from("billing_events").insert({ id: event.id, type: event.type })).error;
  }
  if (claimErr) {
    console.error("[stripe-webhook] billing_events:", claimErr.message);
    return json({ error: "db_error" }, 500);
  }

  try {
    const obj = event.data?.object ?? {};
    let outcome = "ignored";
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        outcome = await handleCheckoutPaid(supa, obj);
        break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        outcome = (await syncSubscription(supa, obj)) ? "synced" : "skipped";
        break;
      case "invoice.paid":
        outcome = await handleInvoicePaid(supa, obj);
        break;
    }
    console.log(`[stripe-webhook] ${event.type} ${event.id}: ${outcome}`);
    await supa.from("billing_events").update({ processed_at: new Date().toISOString() }).eq("id", event.id);
    return json({ received: true, outcome });
  } catch (e) {
    // Soltar el reclamo para que el reintento de Stripe lo vuelva a aplicar.
    await supa.from("billing_events").delete().eq("id", event.id);
    console.error(`[stripe-webhook] ${event.type} ${event.id}:`, (e as Error).message);
    return json({ error: "processing_failed" }, 500);
  }
});
