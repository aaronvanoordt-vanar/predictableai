/**
 * _shared/whatsapp-receipts.ts — qué hace un recibo de WhatsApp (entregado,
 * leído, falló) con la bandeja, la campaña y el lead. Lo llama
 * meta-whatsapp-webhook con cada estado que manda Meta.
 *
 * Reglas:
 *  • El estado del saliente solo avanza: pending → sent → failed → delivered
 *    → read (un "entregado" prueba que llegó aunque después venga una falla).
 *  • Un recibo es un evento de campaña por tipo y por mensaje (idempotente).
 *  • Una falla de ESE envío deja el evento `failed` y el lead sigue con su
 *    cadencia. Dos excepciones, porque no son culpa del lead:
 *      – bloqueo de la CUENTA (131037): se sella send_block y el lead vuelve
 *        al paso, retenido 6 h.
 *      – falla de la PLANTILLA (132001…): se marca la plantilla en
 *        config.template_faults (el motor no la vuelve a mandar en 24 h) y el
 *        lead vuelve al paso, retenido con el motivo, hasta que el usuario
 *        elija otra plantilla y pulse «Reintentar retenidos».
 *  • Un recibo entregado/leído levanta el bloqueo de la cuenta y la marca de
 *    la plantilla; el bloqueo 131037 también se suelta cuando Meta aprueba el
 *    nombre visible (whatsapp.ts#syncMetaAccount).
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import * as waPolicy from "./whatsapp-policy.ts";
import { patchChannelConfig } from "./channel-config.ts";
import * as waReach from "./wa-reachability.ts";
import * as whatsapp from "./whatsapp.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

export type ReceiptKind = "sent" | "delivered" | "read" | "replied" | "failed";

/** Tipos de evento que no son un paso del motor: recibos que llegan después del envío. */
export const RECEIPT_TYPES = ["delivered", "read", "failed", "replied", "opted_out"];

/**
 * Orden de los estados de un saliente: pending → sent → failed → delivered → read.
 * `failed` solo entra si el mensaje no se entregó (un recibo de entrega o
 * lectura prueba que llegó aunque un callback de falla venga después).
 */
export function inboxStatusRank(status: unknown): number {
  switch (String(status ?? "")) {
    case "read": return 4;
    case "delivered": return 3;
    case "failed": return 2;
    case "sent": return 1;
    default: return 0;
  }
}

/** Un recibo de entrega prueba que Meta ya acepta los envíos: se levanta el bloqueo. */
export async function clearAccountBlock(db: SupabaseClient, acc: Json) {
  if (!acc.config?.send_block) return;
  const code = String(acc.config.send_block.code ?? "");
  const config = { ...acc.config };
  delete config.send_block;
  acc.config = (await patchChannelConfig(db, acc.id, {}, ["send_block"])) ?? config;
  // Los demás leads retenidos salen en la próxima corrida, no en 1–6 h.
  await whatsapp.wakeAccountBlockHolds(db, acc.user_id, code);
}

/** Sella / quita la marca de una plantilla en config.template_faults (releída justo antes). */
async function setTemplateFault(db: SupabaseClient, acc: Json, name: string, fault: Json | null) {
  const { data: fresh } = await db.from("channel_accounts").select("config").eq("id", acc.id).maybeSingle();
  const faults: Json = { ...(fresh?.config?.template_faults ?? acc.config?.template_faults ?? {}) };
  if (fault) faults[name] = fault;
  else if (name in faults) delete faults[name];
  else return;
  acc.config = (await patchChannelConfig(db, acc.id, { template_faults: faults })) ??
    { ...(acc.config ?? {}), template_faults: faults };
}

/**
 * Devuelve el enrolamiento al paso cuyo envío falló, retenido `retryMs` con
 * el motivo. Solo si el lead no hizo nada más desde ese envío (el motor ya lo
 * había pasado al nodo siguiente, que espera su demora, o lo dio por
 * terminado si era el último paso): si ya avanzó a otro envío, se deja.
 */
async function rewindToFailedStep(db: SupabaseClient, origin: Json, reason: string, retryMs: number) {
  if (!origin.enrollment_id || !origin.node_id || !origin.created_at) return;
  const { count } = await db
    .from("campaign_events")
    .select("id", { count: "exact", head: true })
    .eq("enrollment_id", origin.enrollment_id)
    .gt("created_at", origin.created_at)
    .not("type", "in", `(${[...RECEIPT_TYPES, "completed"].join(",")})`);
  if (count) return;
  await db.from("campaign_enrollments")
    .update({
      status: "active",
      stop_reason: null,
      next_node_id: origin.node_id,
      next_position: origin.step_position,
      next_run_at: new Date(Date.now() + retryMs).toISOString(),
      error_detail: reason,
    })
    .eq("id", origin.enrollment_id)
    .in("status", ["active", "completed"]);
}

/**
 * Meta bloqueó la cuenta entera (hoy: 131037, nombre visible sin aprobar).
 * Sella `config.send_block` (campaign-run retiene los WhatsApp siguientes sin
 * gastar un envío que Meta va a rechazar) y devuelve el lead al paso.
 */
async function holdForAccountBlock(db: SupabaseClient, acc: Json, origin: Json, code: string, detail: string) {
  const send_block = { code, detail: detail.slice(0, 300), at: new Date().toISOString() };
  acc.config = (await patchChannelConfig(db, acc.id, { send_block })) ?? { ...(acc.config ?? {}), send_block };
  await rewindToFailedStep(db, origin, waPolicy.accountBlockMessage(code), waPolicy.ACCOUNT_BLOCK_RETRY_MS);
}

/**
 * Meta rechazó la PLANTILLA. Se marca (el motor no la manda de nuevo hasta que
 * venza la marca o el usuario elija otra) y el lead vuelve al paso.
 */
async function holdForTemplateFault(db: SupabaseClient, acc: Json, origin: Json, name: string | null, code: string, detail: string) {
  if (name) await setTemplateFault(db, acc, name, { code, detail: detail.slice(0, 300), at: new Date().toISOString() });
  await rewindToFailedStep(db, origin, waPolicy.templateFaultMessage(name, code), waPolicy.ACCOUNT_BLOCK_RETRY_MS);
}

export interface CampaignReceipt {
  local: string;                 // nuestro id del envío (campaign_events.provider_message_id)
  kind: ReceiptKind;
  detail?: string | null;        // motivo de la falla
  wamid?: string | null;
  at?: string | null;
  memberId?: string | null;
  templateName?: string | null;
  source?: string;               // "webhook"
}

/**
 * Registra un recibo de un envío de campaña: evento idempotente y, si es una
 * falla de la cuenta o de la plantilla, el lead vuelve al paso. Devuelve
 * false si el id no es de un envío de campaña.
 */
export async function recordCampaignReceipt(db: SupabaseClient, acc: Json, r: CampaignReceipt): Promise<boolean> {
  const { data: origin } = await db
    .from("campaign_events")
    .select("id, enrollment_id, campaign_id, member_id, step_position, node_id, created_at, payload")
    .eq("user_id", acc.user_id)
    .eq("provider_message_id", r.local)
    .eq("type", "sent")
    .maybeSingle();
  if (!origin) return false;
  const templateName = r.templateName ?? origin.payload?.template_name ?? null;
  if (r.kind === "sent") {
    if (r.wamid) await db.from("campaign_events").update({ payload: { ...(origin.payload ?? {}), wamid: r.wamid } }).eq("id", origin.id);
    return true;
  }
  if ((r.kind === "delivered" || r.kind === "read") && templateName && acc.config?.template_faults?.[templateName]) {
    await setTemplateFault(db, acc, templateName, null);
  }
  const { data: dup } = await db
    .from("campaign_events")
    .select("id")
    .eq("provider_message_id", r.local)
    .eq("type", r.kind)
    .limit(1);
  if (dup && dup.length) return true;
  // ¿Está en WhatsApp? Un entregado/leído lo confirma; #131026 lo marca como
  // sin WhatsApp y ninguna campaña vuelve a mandarle una plantilla
  // (_shared/phone-lines.ts). El número es el del envío, no el del lead hoy.
  if (r.kind === "delivered" || r.kind === "read" || (r.kind === "failed" && r.detail)) {
    const { data: sent } = await db.from("inbox_messages").select("contact_ref, member_id")
      .eq("user_id", acc.user_id).eq("provider_message_id", r.local).limit(1).maybeSingle();
    const phone = sent?.contact_ref;
    const memberId = origin.member_id ?? sent?.member_id ?? r.memberId ?? null;
    if (phone && r.kind === "failed") {
      // Una falla que llega DESPUÉS de un entregado no prueba nada (el estado solo avanza).
      const { count: ok } = await db.from("campaign_events").select("id", { count: "exact", head: true })
        .eq("provider_message_id", r.local).in("type", ["delivered", "read"]);
      if (!ok) await waReach.learnFromFailure(db, acc.user_id, phone, r.detail, "receipt", memberId);
    }
    else if (phone) await waReach.markReach(db, acc.user_id, phone, { status: "has_whatsapp", source: "receipt", memberId });
  }
  await db.from("campaign_events").insert({
    enrollment_id: origin.enrollment_id,
    campaign_id: origin.campaign_id,
    member_id: origin.member_id ?? r.memberId ?? null,
    user_id: acc.user_id,
    channel: "whatsapp",
    type: r.kind,
    step_position: origin.step_position,
    node_id: origin.node_id ?? null,
    provider_message_id: r.local,
    detail: r.kind === "failed" ? (r.detail ?? null) : null,
    payload: { wamid: r.wamid ?? null, at: r.at ?? null, source: r.source ?? "webhook" },
  });
  if (r.kind === "failed" && origin.enrollment_id) {
    const detail = String(r.detail ?? "");
    const block = waPolicy.accountBlockCode(detail);
    if (block) await holdForAccountBlock(db, acc, origin, block, detail);
    else {
      const fault = waPolicy.templateFaultCode(detail);
      if (fault) await holdForTemplateFault(db, acc, origin, templateName, fault, detail);
    }
  }
  return true;
}
