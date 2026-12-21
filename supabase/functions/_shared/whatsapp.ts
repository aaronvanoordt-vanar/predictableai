/**
 * _shared/whatsapp.ts — adaptador de WhatsApp: Meta directo (Cloud API,
 * Embedded Signup). El motor (campaign-run), la Bandeja (inbox-send) y la
 * pestaña de WhatsApp (channel-connect) hablan con "el WhatsApp del usuario"
 * a través de aquí. Qué vive dónde:
 *  • La POLÍTICA (plantillas muertas, fallas de plantilla #132xxx, bloqueos de
 *    la cuenta #131037…, variables, validación del borrador, teléfonos) está en
 *    `_shared/whatsapp-policy.ts` y se reexporta aquí.
 *  • Los recibos (entregado / leído / falló → evento de campaña, lead de
 *    vuelta al paso si la falla es de la cuenta o de la plantilla) están en
 *    `_shared/whatsapp-receipts.ts#recordCampaignReceipt`.
 *  • El cliente de la Graph API es `_shared/meta-whatsapp.ts`; cómo se manda
 *    una plantilla, un texto o un archivo está en `sender()`.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import * as waPolicy from "./whatsapp-policy.ts";
import * as meta from "./meta-whatsapp.ts";
import { patchChannelConfig } from "./channel-config.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

export {
  accountBlockCode, accountBlockMessage, activeAccountBlock, activeTemplateFault, digits, isTemplateApproved,
  isTemplateDead, mediaKindForMime, phoneKey, phoneVariants, SEND_FILE_MAX_BYTES, SEND_IMAGE_MAX_BYTES,
  templateFaultCode, templateFaultMessage, templateVariables, validateTemplateDraft,
} from "./whatsapp-policy.ts";

export type WhatsAppProvider = "meta";
export const WHATSAPP_PROVIDERS: WhatsAppProvider[] = ["meta"];

/** La cuenta de WhatsApp con la que se envía: la de Meta conectada, si no null (pura: deno test). */
export function pickWhatsAppAccount(rows: Json[] | null | undefined): Json | null {
  return (rows ?? []).find((r) => r && r.status === "connected" && r.provider === "meta") ?? null;
}

/** Cuenta de WhatsApp activa del usuario (con secreto: solo service role). */
export async function loadWhatsAppAccount(db: SupabaseClient, userId: string): Promise<Json | null> {
  const { data } = await db.from("channel_accounts").select("*").eq("user_id", userId).in("provider", WHATSAPP_PROVIDERS);
  return pickWhatsAppAccount(data as Json[]);
}

/** Secreto de una cuenta de Meta: JSON {access_token, pin}. */
export function metaSecret(acc: Json): { access_token: string; pin: string } {
  try {
    const s = JSON.parse(String(acc?.secret ?? ""));
    return { access_token: String(s?.access_token ?? ""), pin: String(s?.pin ?? "") };
  } catch {
    return { access_token: "", pin: "" };
  }
}

export function metaCreds(acc: Json): meta.MetaCreds {
  return {
    token: metaSecret(acc).access_token,
    phoneNumberId: String(acc?.config?.phone_number_id ?? ""),
    wabaId: String(acc?.config?.waba_id ?? ""),
  };
}

/** Plantilla del catálogo de la cuenta (config.templates.all) por nombre. */
export function findTemplate(acc: Json, name: string): Json | null {
  return (acc?.config?.templates?.all ?? []).find((t: Json) => t?.name === name) ?? null;
}

// ── Errores comunes ─────────────────────────────────────────────────────────

/** Texto para el usuario, sea cual sea el proveedor que falló. */
export function humanError(err: unknown): string {
  if (err instanceof meta.MetaError) return meta.humanError(err);
  if (err instanceof waPolicy.WhatsAppError) return err.message;
  return (err as Error)?.message || String(err);
}

/** Estado HTTP del proveedor (0 si fue un corte de red u otro error). */
export function errorStatus(err: unknown): number {
  if (err instanceof meta.MetaError || err instanceof waPolicy.WhatsAppError) return err.status;
  return 0;
}

/**
 * La credencial dejó de servir (token vencido o revocado): el motor retiene
 * el paso en vez de darlo por fallido, para no quemar el envío del lead.
 */
export function isAuthError(err: unknown): boolean {
  return err instanceof meta.MetaError && (err.status === 401 || err.code === 190);
}

/** Falla del cliente (4xx): el envío no sale y no tiene sentido reintentarlo igual. */
export function isClientError(err: unknown): boolean {
  const s = errorStatus(err);
  return s >= 400 && s < 500;
}

/**
 * ¿Hay que retener el paso por algo de la CUENTA que se arregla allá? Meta lo
 * contesta en el mismo envío (o después, en el recibo de falla).
 */
export function sendBlockCode(err: unknown): string | null {
  if (!(err instanceof meta.MetaError)) return null;
  return waPolicy.accountBlockCode(err.message);
}

// ── Envíos ──────────────────────────────────────────────────────────────────

export interface TemplateSendInput {
  phone: string;
  template: Json;                    // fila del catálogo (config.templates.all)
  params: Record<string, string>;    // {{variable}} → valor del lead
  localId: string;                   // nuestro id del envío
}

export interface SendResult {
  /** Id con el que se guarda el envío (inbox_messages / campaign_events). */
  messageId: string;
  /** WAMID de WhatsApp si el proveedor lo da al instante (Meta). */
  wamid: string | null;
  conversationId: string | null;
  type?: string | null;
  /** Id del archivo subido a Meta (para volver a mostrarlo en la bandeja). */
  mediaId?: string | null;
}

export interface WhatsAppSender {
  provider: WhatsAppProvider;
  sendTemplate(input: TemplateSendInput): Promise<SendResult>;
  sendText(phone: string, text: string, replyToWamid?: string): Promise<SendResult>;
  sendFile(phone: string, file: File, fileName: string, caption: string, voice: boolean): Promise<SendResult>;
}

/**
 * Por qué una plantilla de Meta no se puede enviar tal como está guardada
 * (pura: deno test). Un encabezado con archivo exige mandar el archivo en cada
 * envío, y Predictable no tiene dónde elegirlo por paso: se omite con motivo.
 */
export function metaTemplateProblem(t: Json): string | null {
  if (t?.media_header) return `La plantilla "${t.name}" lleva un encabezado con ${String(t.media_header).toLowerCase()} y Predictable aún no envía encabezados con archivo. Elige otra plantilla para este paso.`;
  return null;
}

export function sender(acc: Json): WhatsAppSender {
  if (acc?.provider === "meta") {
    const creds = metaCreds(acc);
    return {
      provider: "meta",
      async sendTemplate(input) {
        const problem = metaTemplateProblem(input.template);
        if (problem) throw new meta.MetaError(problem, 400);
        const row: meta.TemplateRow = {
          ...input.template,
          parameter_format: input.template?.parameter_format === "POSITIONAL" ? "POSITIONAL" : "NAMED",
          language: String(input.template?.language || "es"),
        };
        const r = await meta.sendTemplate(creds, input.phone, row, input.params);
        return { messageId: r.wamid, wamid: r.wamid, conversationId: null };
      },
      async sendText(phone, text, replyToWamid) {
        const r = await meta.sendText(creds, phone, text, replyToWamid);
        return { messageId: r.wamid, wamid: r.wamid, conversationId: null };
      },
      async sendFile(phone, file, fileName, caption, voice) {
        const kind = waPolicy.mediaKindForMime(file.type);
        const mediaId = await meta.uploadMedia(creds, file, fileName, file.type || "application/octet-stream");
        const r = await meta.sendMedia(creds, phone, kind, mediaId, { caption: caption || undefined, fileName, voice });
        return { messageId: r.wamid, wamid: r.wamid, conversationId: null, type: kind, mediaId };
      },
    };
  }
  throw new Error("WhatsApp no está conectado con Meta.");
}

/**
 * WAMID al que se puede reaccionar desde la Bandeja, o null (pura: deno test).
 * Solo un mensaje de Meta, solo
 * un mensaje real ya guardado (no otra reacción) y con WAMID: el entrante lo
 * trae como id; el saliente, como id (Meta) o en payload.wamid.
 */
export function reactableWamid(row: Json): string | null {
  if (!row || row.channel !== "whatsapp" || row.provider !== "meta") return null;
  if (row.payload?.type === "reaction") return null;
  const id = String(row.provider_message_id ?? "");
  if (id.startsWith("wamid.")) return id;
  const w = String(row.payload?.wamid ?? "");
  return w.startsWith("wamid.") ? w : null;
}

/** Nombre del proveedor para los textos de error ("WhatsApp no aceptó…" + detalle). */
export function providerLabel(acc: Json): string {
  return "Meta";
}

// ── Cuenta de Meta: catálogo y calidad ──────────────────────────────────────

/**
 * Relee de Meta lo que la UI y el motor necesitan de una cuenta: el catálogo
 * de plantillas (`config.templates.all`) y/o el
 * número con su calidad y su tope (`config.quality`, `config.phone`). Escribe
 * solo esas claves con patchChannelConfig (nunca pisa send_block ni
 * template_faults). Cada parte falla por separado y deja su error a la vista.
 */
export async function syncMetaAccount(db: SupabaseClient, acc: Json, what: { templates?: boolean; phone?: boolean } = { templates: true, phone: true }): Promise<Json> {
  const creds = metaCreds(acc);
  const set: Json = {};
  const now = new Date().toISOString();
  if (what.phone) {
    try {
      const p = await meta.getPhone(creds.token, creds.phoneNumberId);
      set.phone = p.display_phone_number || acc.config?.phone || "";
      set.verified_name = p.verified_name || acc.config?.verified_name || "";
      set.phone_info = p;
      set.quality = meta.mergeQuality(acc.config?.quality, {
        rating: p.quality_rating, tier: p.messaging_limit_tier, status: p.status, name_status: p.name_status, new_name_status: p.new_name_status,
      }, now);
      set.phone_error = null;
    } catch (e) {
      set.phone_error = humanError(e);
    }
  }
  if (what.templates) {
    const prevT: Json = acc.config?.templates ?? {};
    try {
      const list = await meta.listTemplates(creds.token, creds.wabaId);
      set.templates = { ...prevT, all: list, catalogue_error: null, error: null, synced_at: now };
    } catch (e) {
      set.templates = { ...prevT, all: prevT.all ?? [], catalogue_error: humanError(e), synced_at: prevT.synced_at ?? null };
    }
  }
  acc.config = (await patchChannelConfig(db, acc.id, set)) ?? { ...(acc.config ?? {}), ...set };
  // Meta ya aprobó el nombre visible: el bloqueo 131037 se suelta ahora mismo
  // en vez de esperar a la prueba de cada 6 h.
  // Como mucho una vez cada 6 h: si tras volver a registrar el número Meta
  // sigue respondiendo 131037, no se quema un envío en cada corrida.
  const lastRelease = Date.parse(acc.config?.name_release_at ?? "") || 0;
  if (waPolicy.nameApprovalReleasesBlock(acc.config) && Date.now() - lastRelease >= REREGISTER_MIN_MS) {
    const name_release_at = new Date().toISOString();
    acc.config = (await patchChannelConfig(db, acc.id, { name_release_at })) ?? { ...(acc.config ?? {}), name_release_at };
    await releaseAccountBlock(db, acc, "name_approved");
  }
  return acc;
}

/**
 * Suelta el bloqueo de cuenta (config.send_block): vence su plazo para que la
 * próxima corrida pruebe UN envío ya (waPolicy.releasedAccountBlock) y adelanta a
 * ahora a los leads retenidos por él. Lo usan la aprobación del nombre visible
 * que lee syncMetaAccount y el botón «Meta ya lo aprobó: reintentar» de
 * Canales (channel-connect `release_send_block`).
 */
export async function releaseAccountBlock(db: SupabaseClient, acc: Json, reason: string): Promise<void> {
  const block = acc.config?.send_block;
  if (!block?.code) return;
  // El nombre de un número de Meta se aprueba DESPUÉS de registrarlo en la
  // Cloud API (Predictable lo registra al conectar, cuando el nombre aún está
  // en revisión). Hasta volver a registrarlo, Meta sigue respondiendo 131037
  // a cada envío aunque WhatsApp Manager diga «aprobado» (2026-12-21).
  if (acc.provider === "meta" && String(block.code) === "131037") await reregisterMetaPhone(db, acc);
  const send_block = waPolicy.releasedAccountBlock(block, reason, new Date());
  acc.config = (await patchChannelConfig(db, acc.id, { send_block })) ?? { ...(acc.config ?? {}), send_block };
  await wakeAccountBlockHolds(db, acc.user_id, String(block.code));
}

/** Meta limita el registro (10 por número cada 72 h): como mucho uno cada 6 h. */
export const REREGISTER_MIN_MS = 6 * 60 * 60 * 1000;

/**
 * Vuelve a registrar el número de Meta en la Cloud API con su PIN (POST
 * /{phone_number_id}/register, idempotente): así toma el nombre visible
 * aprobado. Guarda el resultado en `config.reregister` (hora y error) para
 * verlo en Canales. Un número de coexistencia no se registra (vive en la app).
 */
export async function reregisterMetaPhone(db: SupabaseClient, acc: Json, force = false): Promise<{ ok: boolean; error: string | null }> {
  if (acc?.provider !== "meta" || acc.config?.mode === "coexistence") return { ok: false, error: null };
  const prev = acc.config?.reregister ?? {};
  const last = Date.parse(prev.at ?? "") || 0;
  if (!force && prev.ok && Date.now() - last < REREGISTER_MIN_MS) return { ok: true, error: null };
  const creds = metaCreds(acc);
  const pin = metaSecret(acc).pin;
  if (!creds.token || !creds.phoneNumberId || !pin) return { ok: false, error: "Falta el token o el PIN del número: vuelve a conectar WhatsApp." };
  let error: string | null = null;
  try { await meta.registerPhone(creds.token, creds.phoneNumberId, pin); }
  catch (e) { error = humanError(e); console.error("[whatsapp] reregister:", error); }
  const reregister = { at: new Date().toISOString(), ok: !error, error };
  acc.config = (await patchChannelConfig(db, acc.id, { reregister })) ?? { ...(acc.config ?? {}), reregister };
  return { ok: !error, error };
}

/**
 * Adelanta a ahora los enrolamientos activos retenidos por un bloqueo de
 * cuenta (el motor deja el código en error_detail, p. ej. «(131037)»). No
 * salta el paso: el motor lo vuelve a evaluar.
 */
export async function wakeAccountBlockHolds(db: SupabaseClient, userId: unknown, code: string): Promise<void> {
  if (!userId || !code) return;
  const { error } = await db.from("campaign_enrollments")
    .update({ next_run_at: new Date().toISOString() })
    .eq("user_id", String(userId))
    .eq("status", "active")
    .ilike("error_detail", `%(${code})%`);
  if (error) console.error("[whatsapp] wakeAccountBlockHolds:", error.message);
}
