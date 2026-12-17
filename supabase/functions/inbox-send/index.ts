/**
 * inbox-send — Supabase Edge Function
 *
 * Responder desde la bandeja unificada (Campañas → Respuestas) y marcar
 * leídos. Auth: Bearer <user JWT>, validado con auth.getUser() — mismo
 * patrón que channel-connect (el verify_jwt de la plataforma también
 * aceptaría la anon key pública).
 *
 * POST body (una de estas formas):
 *  WhatsApp sale por el adaptador _shared/whatsapp.ts (2026-10-17): por el
 *  proveedor al que escribió el lead si sigue conectado; si no, por la cuenta
 *  activa (Meta directo si está conectada, si no WATI).
 *  • { channel: "whatsapp", member_id | contact_ref, body }
 *      Texto de sesión (WATI: POST /api/ext/v3/conversations/messages/text;
 *      Meta: POST /{phone_number_id}/messages).
 *      Solo dentro de la ventana de 24 h: último WhatsApp ENTRANTE del lead en
 *      inbox_messages (o campaign_enrollments.last_inbound_whatsapp_at) hace
 *      menos de 24 h; si no → 409 {error:"whatsapp_window_closed"}. Fuera de
 *      la ventana Meta solo acepta plantillas: por eso existe
 *      { channel: "whatsapp", member_id | contact_ref, template: "<nombre de una plantilla aprobada>" },
 *      que manda esa plantilla APROBADA del catálogo de la cuenta
 *      (mismo camino que un paso de campaña). `contact_ref` (dígitos del
 *      número) sirve para contestar a un número que escribió y no está en
 *      ninguna lista. → { message: <fila de inbox_messages> }
 *  • multipart/form-data { channel: "whatsapp", member_id | contact_ref,
 *      file, body? } — foto (JPEG/PNG, ≤ 5 MB), video, audio o documento
 *      (≤ 16 MB) con pie opcional (`body`). Misma ventana de 24 h que el
 *      texto; sale por POST /api/ext/v3/conversations/messages/file y se
 *      guarda con payload.type/media/wati_id para que la bandeja lo pinte.
 *  • { action: "linkedin_invite", member_id }
 *      Solicitud de conexión de LinkedIn (sin nota) a un lead de Listas desde
 *      la cuenta propia (Unipile), con un clic (2026-11-09). Respeta los mismos
 *      topes por cuenta que el motor (_shared/linkedin-limits.ts; cuenta como
 *      `connection_sent` con payload.via = "unipile", así el motor también la
 *      descuenta), el bloqueo de la cuenta y la lista «No contactar». Cobra
 *      1 crédito (linkedin_send) solo si la invitación sale; sin saldo, 402
 *      insufficient_credits. → { status: "sent" | "already_connected" | "pending", charged }
 *  • { channel: "linkedin", member_id | contact_ref, body }
 *      Con la cuenta de LinkedIn propia conectada (Unipile, 2026-10-17):
 *      responde en el chat de LinkedIn del lead (el chat de la conversación,
 *      o uno nuevo si ya son contactos). Sin Unipile → 501
 *      {error:"linkedin_send_unavailable"}: Dripify no expone envío por API
 *      (comprobado el 2026-09-14) y la bandeja copia el texto y abre el perfil.
 *  • { action: "link_member", member_id, channel, contact_ref }
 *      Enlaza a un lead de mis listas las filas de la bandeja de ese contacto
 *      (URL de LinkedIn, dígitos del teléfono o email) que estaban sin lead:
 *      UPDATE inbox_messages SET member_id WHERE user_id = uid AND channel AND
 *      contact_ref AND member_id IS NULL → { updated: n }
 *  • { channel: "email", member_id, body, subject? }
 *      Si la conversación ya va por un buzón propio, o la campaña del lead /
 *      el canal eligieron buzones propios: sale por ese buzón como respuesta
 *      en el mismo hilo (_shared/mailbox-send.ts). Si no:
 *      Email individual por Apollo con la credencial del usuario
 *      (_shared/apollo-auth.ts: su OAuth o la key de la plataforma):
 *      contacto de Apollo = enrollment.provider_refs.apollo_contact_id →
 *      member.apollo_contact_id → se crea con POST /contacts. Remitente = la
 *      cuenta de la última campaña del lead, o la cuenta por defecto del
 *      Apollo conectado, o la primera de GET /email_accounts. Borrador
 *      (POST /emailer_messages, con in_response_to_emailer_message_id del
 *      último envío nuestro — Apollo lo ignora hoy y abre hilo nuevo, pero es
 *      lo documentado) + send_now.  → { message }
 *  • { action: "react", id: uuid, emoji } (2026-10-17) — reacción con emoji
 *      ("" la quita) a un WhatsApp de la conversación, SOLO con WhatsApp
 *      directo con Meta (whatsapp.reactableWamid). Misma ventana de 24 h que
 *      el texto. Se guarda como fila saliente payload.type = "reaction"
 *      (emoji, reacts_to = WAMID, reacts_to_id = fila) → { message }.
 *      Con un mensaje de WATI → 410 reaction_unsupported: la API de WATI no
 *      permite enviar reacciones (2026-10-01, ver docs/OMNICANAL.md); solo
 *      responde así a una pestaña con la versión vieja de la bandeja.
 *  • { action: "media", id: uuid }
 *      Devuelve EL ARCHIVO (no JSON) de una foto, video, sticker, audio o
 *      documento de un WhatsApp, del lead o nuestro (bandeja o UI de WATI):
 *      la fila de inbox_messages
 *      tiene que ser del usuario. Se baja de WATI con la credencial de su
 *      cuenta (v3 por id de mensaje; si no, v1 por fileName). Las filas
 *      guardadas antes del 2026-09-30 no tienen el id de WATI: se busca en el
 *      historial de la conversación y se guarda en payload.wati_id.
 *      Content-Type deducido de los bytes (WATI manda octet-stream).
 *  • { action: "sync_all" }   «Sincronizar todo»: WhatsApp (historial de WATI) + email (Apollo
 *                              y buzones propios vía mailbox-sync) + LinkedIn (Dripify), ya,
 *                              sin esperar los 15 min del cron.
 *  • { action: "sync_wati" }
 *      Trae del historial de WATI lo que no está en la bandeja: mensajes
 *      escritos en la UI de WATI (o por sus bots) y entrantes que el webhook
 *      no entregó (_shared/wati-history.ts). Un pase por llamada, cortado a
 *      ~60 s; con otro pase en menos de 2 min devuelve el último resultado.
 *      → { conversations, inserted, pending, error, at }
 *  • { action: "mark_read", ids: [uuid…] }
 *      UPDATE inbox_messages SET read_at = now() WHERE id = ANY(ids) AND
 *      user_id = uid AND direction = 'in' AND read_at IS NULL → { updated: n }
 *
 * Créditos: responder a mano no cuesta (`inbox_reply` = 0 en
 * _shared/credit-costs.ts, docs/PRICING.md). Si algún día vuelve a costar, se
 * cobra sin bloquear: si no hay saldo se loguea y el mensaje sale igual.
 *
 * Secretos: SUPABASE_*, APOLLO_API_KEY (fallback), APOLLO_OAUTH_CLIENT_ID/SECRET.
 */

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import { CREDIT_COSTS } from "../_shared/credit-costs.ts";
import { reserveCredits, settleReservation } from "../_shared/credits.ts";
import { patchChannelConfig } from "../_shared/channel-config.ts";
import * as wati from "../_shared/wati.ts";
import * as whatsapp from "../_shared/whatsapp.ts";
import * as meta from "../_shared/meta-whatsapp.ts";
import { isWebmAudio, WebmOpusError, webmOpusToOgg } from "../_shared/webm-opus.ts";
import { syncWatiHistory } from "../_shared/wati-history.ts";
import * as apolloAuth from "../_shared/apollo-auth.ts";
import * as unipile from "../_shared/unipile.ts";
import * as liAccounts from "../_shared/linkedin-accounts.ts";
import * as liLimits from "../_shared/linkedin-limits.ts";
import { activeBlock } from "../_shared/linkedin-limits.ts";
import * as suppression from "../_shared/suppression.ts";
import { canonicalLinkedinUrl } from "../_shared/dripify.ts";
import { MailboxError, sendViaMailboxes } from "../_shared/mailbox-send.ts";
import { resolveEmailProvider } from "../_shared/mailbox-rotation.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const WHATSAPP_SESSION_MS = 24 * 60 * 60 * 1000;
const LINKEDIN_SEND_COST: number = CREDIT_COSTS.linkedin_send; // invitación a mano desde Listas, igual que en campaña
const REPLY_COST: number = CREDIT_COSTS.inbox_reply; // _shared/credit-costs.ts ↔ js/credit-costs.js
const MAX_BODY = 4000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

function svc(): SupabaseClient {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );
}

function bodyToHtml(text: string): string {
  const esc = String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const paras = esc.split(/\n{2,}/).map((p) => p.replace(/\n/g, "<br>"));
  return paras.filter((p) => p.length).map((p) => "<p>" + p + "</p>").join("") || "<p></p>";
}

class HttpError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function spendCredits(db: SupabaseClient, userId: string) {
  if (REPLY_COST <= 0) return;
  const { data, error } = await db.rpc("spend_credits", { p_user_id: userId, p_amount: REPLY_COST });
  if (error || data === null || data === undefined) {
    console.warn("[inbox-send] spend_credits:", error?.message ?? "sin saldo");
    return;
  }
  await db.from("credit_transactions").insert({ user_id: userId, delta: -REPLY_COST, reason: "campaign_send" });
}

/** Enrolamiento más relevante del lead: uno vivo si existe, si no el más reciente. */
async function latestEnrollment(db: SupabaseClient, userId: string, memberId: string): Promise<Json | null> {
  const { data } = await db
    .from("campaign_enrollments")
    .select("id, campaign_id, status, last_inbound_whatsapp_at, provider_refs, created_at")
    .eq("user_id", userId)
    .eq("member_id", memberId)
    .order("created_at", { ascending: false })
    .limit(10);
  const list: Json[] = data ?? [];
  return list.find((e) => ["active", "processing", "paused", "replied"].includes(e.status)) ?? list[0] ?? null;
}

// ── WhatsApp (sesión) ───────────────────────────────────────────────────────

function firstName(m: Json): string {
  const f = String(m?.first_name ?? "").trim();
  if (f) return f;
  return String(m?.name ?? "").trim().split(/\s+/)[0] || "";
}

/**
 * Plantilla pedida desde la bandeja: el NOMBRE de cualquier plantilla del
 * catálogo del usuario (config.templates.all, que sincroniza channel-connect).
 * "a"|"b"|"c" (las tres ranuras de saludo que Predictable creaba hasta el
 * 2026-10-02) se sigue aceptando por si llega de una pestaña vieja.
 */
function resolveTemplate(acc: Json, template: string): { name: string; body: string; status: string } {
  const raw = String(template ?? "").trim();
  if (/^(template_)?[abc]$/i.test(raw)) {
    const tpl = acc.config?.templates?.items?.[raw.slice(-1).toLowerCase()];
    if (!tpl?.name) throw new HttpError("Esa plantilla de saludo no existe en tu cuenta de WhatsApp. Reconecta el canal para crearla.", 400, "whatsapp_template_missing");
    return { name: String(tpl.name), body: String(tpl.body ?? ""), status: String(tpl.status ?? "PENDING") };
  }
  const found = (acc.config?.templates?.all ?? []).find((t: Json) => String(t?.name) === raw);
  if (!found) {
    throw new HttpError(`No encontramos la plantilla "${raw}" en tu cuenta de WhatsApp. Abre Campañas → WhatsApp y pulsa "Sincronizar".`, 400, "whatsapp_template_missing");
  }
  return { name: String(found.name), body: String(found.body ?? ""), status: String(found.status ?? "PENDING") };
}

/** Valor de una variable de plantilla para este lead ("" si no lo sabemos). */
function memberField(variable: string, m: Json | null): string {
  const k = variable.toLowerCase();
  if (/^(name|nombre|first_name|1)$/.test(k)) return firstName(m);
  if (/^(full_name|nombre_completo|fullname)$/.test(k)) return String(m?.name ?? "").trim();
  if (/^(company|empresa|compania)$/.test(k)) return String(m?.company ?? "").trim();
  if (/^(title|cargo|puesto|rol)$/.test(k)) return String(m?.title ?? "").trim();
  return "";
}

function templateParams(body: string, m: Json | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of wati.templateVariables(body)) out[v] = memberField(v, m);
  return out;
}

/**
 * WhatsApp por WATI. `member` puede ser null cuando se contesta a un número
 * que escribió sin estar en ninguna lista (`contactRef` = dígitos). Con
 * `template` (nombre de una plantilla aprobada) sale esa plantilla en vez de
 * texto libre: es lo único que Meta acepta fuera de la ventana de 24 h.
 */
/**
 * Números a los que se intenta un mensaje de sesión, en orden: primero el
 * waId del último entrante (con ese número abrió WATI la conversación), luego
 * el del lead y sus otras formas (52…/521…, 54…/549…).
 */
function whatsappProviderLabel(provider: unknown): string {
  return provider === "wati" ? "WATI" : provider === "meta" ? "WhatsApp con Meta" : "WhatsApp anterior";
}

function sessionTargets(phone: string, inboundRef: unknown): string[] {
  const first = wati.digits(inboundRef);
  const out = new Set<string>();
  if (first && wati.phoneKey(first) === wati.phoneKey(phone)) out.add(first);
  out.add(phone);
  for (const v of wati.phoneVariants(phone)) out.add(v);
  return [...out];
}


/**
 * Prueba cada número mientras WATI responda 404 o 5xx. Un 500 «Unexpected
 * Error» llegó con el 52… de la lista cuando el lead escribía desde 521…
 * (2026-10-08) y antes cortaba sin probar el otro. Si todos fallan se
 * reporta el primer error que no sea 404: es el que explica algo.
 */
async function withSessionTarget<T>(wa: whatsapp.WhatsAppSender, targets: string[], send: (to: string) => Promise<T>): Promise<T> {
  let first: unknown;
  let last: unknown;
  // Meta responde con el motivo real: un solo intento, al waId del lead.
  for (const to of wa.provider === "meta" ? targets.slice(0, 1) : targets) {
    try {
      return await send(to);
    } catch (e) {
      last = e;
      if (!wa.retryOtherNumber(e)) throw e;
      if (first === undefined && whatsapp.errorStatus(e) !== 404) first = e;
    }
  }
  throw first ?? last;
}

/** Estado HTTP de la respuesta a la bandeja para un error del proveedor. */
function sendStatus(e: unknown): number {
  return whatsapp.isClientError(e) ? 400 : 502;
}

const FILE_LABEL: Record<string, string> = { image: "📷 Foto", video: "🎬 Video", audio: "🎤 Audio", document: "📄 Documento" };

/** Mensaje de la bandeja al que se responde (solo del propio usuario), reducido a lo que se guarda en el payload. */
async function loadReplyTo(db: SupabaseClient, userId: string, id: string): Promise<Json | null> {
  if (!UUID_RE.test(id)) return null;
  const { data } = await db.from("inbox_messages")
    .select("id, direction, channel, provider, body, provider_message_id, provider_conversation_id, payload")
    .eq("id", id).eq("user_id", userId).maybeSingle();
  if (!data) return null;
  const pid = String(data.provider_message_id ?? "");
  const wamid = String(data.payload?.wamid ?? "") || (/^wamid\./.test(pid) ? pid : "");
  return {
    ref: { id: data.id, direction: data.direction, channel: data.channel, body: String(data.body ?? "").slice(0, 240) },
    wamid: wamid || null,
    emailId: data.channel === "email" && data.direction === "out" && data.provider === "apollo" && pid ? pid : null,
    mailbox: data.channel === "email" && data.provider === "mailbox" ? mailboxThreadOf(data) : null,
  };
}

async function sendWhatsApp(db: SupabaseClient, userId: string, member: Json | null, contactRef: string, text: string, template: string, file: File | null = null, voice = false, replyTo: Json | null = null): Promise<Json> {
  const phone = wati.digits(member?.phone || contactRef);
  if (!phone) throw new HttpError("El lead no tiene teléfono.", 400, "member_without_phone");
  // Las tres lecturas son independientes: van en paralelo (antes eran tres
  // idas y vueltas seguidas a Postgres antes de tocar WATI).
  const lastInQuery = () => {
    let q = db
      .from("inbox_messages")
      .select("sent_at, contact_ref, provider")
      .eq("user_id", userId)
      .eq("channel", "whatsapp")
      .eq("direction", "in")
      .order("sent_at", { ascending: false })
      .limit(1);
    // El mismo número puede estar como 52… (lista) o 521… (waId de WATI).
    const refs = wati.phoneVariants(phone);
    q = member ? q.or(`member_id.eq.${member.id},contact_ref.in.(${refs.join(",")})`) : q.in("contact_ref", refs);
    return q.maybeSingle();
  };
  const [{ data: accounts }, en, lastInRes] = await Promise.all([
    db.from("channel_accounts").select("*").eq("user_id", userId).in("provider", whatsapp.WHATSAPP_PROVIDERS),
    member ? latestEnrollment(db, userId, member.id) : Promise.resolve(null),
    lastInQuery(),
  ]);
  // Se contesta por el número al que escribió el lead (si ese canal sigue
  // conectado); si no, por la cuenta activa (Meta, si no WATI).
  const lastIn = lastInRes?.data as Json | null;
  const connected = ((accounts ?? []) as Json[]).filter((a) => a.status === "connected");
  const acc = connected.find((a) => a.provider === lastIn?.provider) ?? whatsapp.pickWhatsAppAccount(connected);
  if (!acc) throw new HttpError("WhatsApp no está conectado.", 428, "whatsapp_not_connected");
  const wa = whatsapp.sender(acc);

  if (template) {
    const tpl = resolveTemplate(acc, template);
    // Misma clasificación que campaign-run (_shared/wati.ts, cubierta por deno test).
    if (wati.isTemplateDead(tpl.status) || /missing/i.test(tpl.status)) {
      throw new HttpError(`La plantilla "${tpl.name}" ya no sirve para enviar (${tpl.status}). Elige otra aprobada o crea una nueva en Campañas → WhatsApp.`, 409, "whatsapp_template_unusable");
    }
    if (!wati.isTemplateApproved(tpl.status)) throw new HttpError(`La plantilla "${tpl.name}" aún no está aprobada por Meta (${tpl.status}).`, 409, "whatsapp_template_not_approved");
    if (acc.provider === "meta") {
      const problem = whatsapp.metaTemplateProblem(tpl);
      if (problem) throw new HttpError(problem, 409, "whatsapp_template_unusable");
    }
    const params = templateParams(tpl.body, member);
    const missing = Object.keys(params).filter((k) => !params[k]);
    if (missing.length) {
      throw new HttpError(
        `La plantilla "${tpl.name}" necesita ${missing.map((k) => `{{${k}}}`).join(", ")} y no lo tenemos guardado de este contacto.`,
        400, "whatsapp_template_missing_params",
      );
    }
    let bodyText = String(tpl.body ?? "");
    for (const [k, v] of Object.entries(params)) {
      bodyText = bodyText.replace(new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, "gi"), v);
    }
    const localId = crypto.randomUUID();
    let sent: whatsapp.SendResult;
    try {
      sent = await wa.sendTemplate({
        template: tpl,
        broadcastName: `px_inbox_${localId.slice(0, 8)}`,
        phone,
        localId,
        params,
      });
    } catch (e) {
      throw new HttpError("WhatsApp no aceptó la plantilla: " + whatsapp.humanError(e), sendStatus(e), "whatsapp_send_failed");
    }
    const [{ data: row, error }] = await Promise.all([db.from("inbox_messages").insert({
      user_id: userId, member_id: member?.id ?? null, channel: "whatsapp", provider: acc.provider, direction: "out",
      contact_ref: phone, body: bodyText, provider_message_id: sent.messageId, status: "pending", sent_at: new Date().toISOString(),
      campaign_id: en?.campaign_id ?? null, enrollment_id: en?.id ?? null,
      payload: { source: "inbox_reply", content_kind: "template", template_name: tpl.name, ...(sent.wamid ? { wamid: sent.wamid } : {}) },
    }).select("*").single().then((r) => r), spendCredits(db, userId)]);
    if (error) throw new HttpError("La plantilla salió pero no se pudo guardar en la bandeja: " + error.message, 500);
    return row;
  }

  // La ventana de 24 h es de UN número: si el lead escribió a otra cuenta
  // (p. ej. el número de WATI, ya desconectado) y aquí se respondería desde
  // la de Meta, con este número no hay conversación abierta. Meta rechazaría
  // el texto (2026-11-13: respondía #131037 y la Bandeja lo mostraba como si
  // faltara aprobar el nombre): solo una plantilla abre la conversación.
  if (lastIn?.provider && lastIn.provider !== acc.provider) {
    throw new HttpError(
      `Este contacto te escribió a tu número de ${whatsappProviderLabel(lastIn.provider)}, que ya no está conectado. Con tu número actual de WhatsApp no tienes una conversación abierta con él: Meta solo acepta una plantilla aprobada para empezarla.`,
      409, "whatsapp_window_closed",
    );
  }

  // Ventana de 24 h: último entrante de ese número por WhatsApp.
  const now = Date.now();
  const candidates = [lastIn?.sent_at, en?.last_inbound_whatsapp_at].map((v) => (v ? Date.parse(v) : 0)).filter((n) => n > 0);
  const lastInbound = candidates.length ? Math.max(...candidates) : 0;
  if (!lastInbound || now - lastInbound > WHATSAPP_SESSION_MS) {
    throw new HttpError("La ventana de 24 h de WhatsApp está cerrada.", 409, "whatsapp_window_closed");
  }

  // WATI abre la conversación con el waId del que escribió el lead (521… en
  // celulares de México, 549… en Argentina), no con el número de la lista
  // (52…/54…): mandar texto o archivo al otro número responde 404
  // "Conversation with phone number … not found" (2026-10-07).
  const targets = sessionTargets(phone, lastIn?.contact_ref);

  if (file) return await sendWhatsAppFile(db, userId, member, phone, targets, acc, wa, en, file, text, voice);

  let r: whatsapp.SendResult;
  try {
    try {
      r = await withSessionTarget(wa, targets, (to) => wa.sendText(to, text, replyTo?.wamid || undefined));
    } catch (e) {
      // El proveedor no aceptó citar el mensaje (4xx, o un 500 sin motivo): se
      // envía igual sin cita (la cita queda en la bandeja).
      const st = whatsapp.errorStatus(e);
      if (!replyTo?.wamid || !(st >= 400 && st !== 404)) throw e;
      r = await withSessionTarget(wa, targets, (to) => wa.sendText(to, text));
    }
  } catch (e) {
    // Cuerpo completo del proveedor en los logs de la función: es lo que dice el motivo real.
    console.error("inbox-send whatsapp text failed", { provider: acc.provider, phone, targets, quoted: Boolean(replyTo?.wamid), http: whatsapp.errorStatus(e), body: JSON.stringify((e as { body?: unknown })?.body ?? null).slice(0, 1500) });
    throw new HttpError("WhatsApp no aceptó el mensaje: " + whatsapp.humanError(e), sendStatus(e), "whatsapp_send_failed");
  }
  const [{ data: row, error }] = await Promise.all([db.from("inbox_messages").insert({
    user_id: userId,
    member_id: member?.id ?? null,
    channel: "whatsapp",
    provider: acc.provider,
    direction: "out",
    contact_ref: phone,
    body: text,
    provider_message_id: r.messageId,
    provider_conversation_id: r.conversationId,
    status: "pending",
    sent_at: new Date().toISOString(),
    campaign_id: en?.campaign_id ?? null,
    enrollment_id: en?.id ?? null,
    payload: {
      source: "inbox_reply",
      ...(acc.provider === "wati" ? { wati_message_id: r.messageId } : { wamid: r.wamid }),
      ...(replyTo ? { reply_to: replyTo.ref } : {}),
    },
  }).select("*").single().then((r) => r), spendCredits(db, userId)]);
  if (error) throw new HttpError("El mensaje salió pero no se pudo guardar en la bandeja: " + error.message, 500);
  return row;
}

/**
 * Foto, video, audio o documento desde la bandeja (dentro de la ventana de
 * 24 h). `voice` = nota de voz grabada en la bandeja (ya convertida a Ogg).
 */
async function sendWhatsAppFile(
  db: SupabaseClient, userId: string, member: Json | null, phone: string, targets: string[], acc: Json, wa: whatsapp.WhatsAppSender, en: Json, file: File, captionIn: string, voice = false,
): Promise<Json> {
  const kind = wati.mediaKindForMime(file.type);
  // WhatsApp no admite pie en un audio: la bandeja manda el texto aparte.
  const caption = kind === "audio" ? "" : captionIn;
  const max = kind === "image" ? wati.SEND_IMAGE_MAX_BYTES : wati.SEND_FILE_MAX_BYTES;
  if (!file.size) throw new HttpError("El archivo está vacío.", 400, "whatsapp_file_invalid");
  if (file.size > max) {
    throw new HttpError(`WhatsApp acepta ${kind === "image" ? "fotos" : "archivos"} de hasta ${Math.round(max / 1024 / 1024)} MB.`, 413, "whatsapp_file_too_large");
  }
  const fileName = String(file.name || "archivo").replace(/[\r\n"]/g, "").slice(0, 120) || "archivo";
  let r: whatsapp.SendResult;
  try {
    r = await withSessionTarget(wa, targets, (to) => wa.sendFile(to, file, fileName, caption, voice));
  } catch (e) {
    console.error("inbox-send whatsapp file failed", { provider: acc.provider, phone, http: whatsapp.errorStatus(e), body: JSON.stringify((e as { body?: unknown })?.body ?? null).slice(0, 1500) });
    throw new HttpError("WhatsApp no aceptó el archivo: " + whatsapp.humanError(e), sendStatus(e), "whatsapp_send_failed");
  }
  const type = r.type && wati.isMediaType(r.type) ? r.type : kind;
  const [{ data: row, error }] = await Promise.all([db.from("inbox_messages").insert({
    user_id: userId,
    member_id: member?.id ?? null,
    channel: "whatsapp",
    provider: acc.provider,
    direction: "out",
    contact_ref: phone,
    body: caption || FILE_LABEL[type] || FILE_LABEL.document,
    provider_message_id: r.messageId,
    provider_conversation_id: r.conversationId,
    status: "pending",
    sent_at: new Date().toISOString(),
    campaign_id: en?.campaign_id ?? null,
    enrollment_id: en?.id ?? null,
    payload: {
      source: "inbox_reply", type, media: true,
      ...(acc.provider === "wati" ? { wati_id: r.messageId, wati_message_id: r.messageId } : { wamid: r.wamid, meta_media_id: r.mediaId ?? null }),
      caption: caption || null, file_name: fileName, mime: file.type || null, ...(voice ? { voice: true } : {}),
    },
  }).select("*").single().then((r) => r), spendCredits(db, userId)]);
  if (error) throw new HttpError("El archivo salió pero no se pudo guardar en la bandeja: " + error.message, 500);
  return row;
}

// ── Email (buzones propios) ─────────────────────────────────────────────────

/** Hilo de un mensaje de buzón propio de la Bandeja: a qué Message-ID responder y desde qué buzón. */
function mailboxThreadOf(row: Json): Json {
  const p = row?.payload ?? {};
  return {
    messageId: p.message_id || row.provider_message_id || null,
    references: Array.isArray(p.references) ? p.references : [],
    threadId: p.provider_thread_id || row.provider_conversation_id || null,
    mailboxId: p.mailbox_id || null,
    subject: p.subject || null,
  };
}

/**
 * ¿La respuesta sale por un buzón propio? Sí, salvo que la conversación vaya
 * por Apollo (último email con el lead de provider 'apollo', o su campaña
 * eligió Apollo) y el usuario tenga su propio Apollo conectado.
 */
async function emailRoute(db: SupabaseClient, userId: string, member: Json, replyTo: Json | null): Promise<{ mailbox: boolean; thread: Json | null }> {
  if (replyTo?.mailbox) return { mailbox: true, thread: replyTo.mailbox };
  const { data: last } = await db.from("inbox_messages")
    .select("provider, provider_message_id, provider_conversation_id, payload")
    .eq("user_id", userId).eq("member_id", member.id).eq("channel", "email")
    .order("sent_at", { ascending: false }).limit(1).maybeSingle();
  if (last?.provider === "mailbox") return { mailbox: true, thread: mailboxThreadOf(last) };
  // Un hilo que va por Apollo (campaña que eligió Apollo, 2026-12-17) se
  // responde por Apollo si el usuario sigue con SU Apollo conectado; si no,
  // desde los buzones propios (la key compartida nunca envía correo).
  const en = await latestEnrollment(db, userId, member.id);
  let sender: Json = null;
  if (en?.campaign_id) {
    const { data: camp } = await db.from("campaigns").select("sender").eq("id", en.campaign_id).maybeSingle();
    sender = camp?.sender ?? null;
  }
  const wantsApollo = last?.provider === "apollo" || resolveEmailProvider(sender, null) === "apollo";
  if (!wantsApollo) return { mailbox: true, thread: null };
  const own = await apolloAuth.resolveApolloAuth(db, userId).then((a) => !!a && a.mode !== "platform", () => false);
  return { mailbox: !own, thread: null };
}

async function sendEmailFromMailbox(db: SupabaseClient, userId: string, member: Json, text: string, subjectIn: string, thread: Json | null, replyTo: Json | null): Promise<Json> {
  const email = String(member.email ?? "");
  const en = await latestEnrollment(db, userId, member.id);
  let out;
  try {
    out = await sendViaMailboxes(db, {
      userId, member, to: email, subject: subjectIn, text, kind: "reply",
      campaignId: en?.campaign_id ?? null, enrollmentId: en?.id ?? null,
      replyTo: thread,
      inboxPayload: { source: "inbox_reply", ...(replyTo ? { reply_to: replyTo.ref } : {}) },
    });
  } catch (e) {
    if (e instanceof MailboxError) {
      throw new HttpError(e.message, e.kind === "auth" ? 428 : e.kind === "temporary" ? 502 : 400, e.kind === "auth" ? "email_reauth_required" : "email_send_failed");
    }
    throw e;
  }
  if (!out.ok) {
    if (out.noMailbox) throw new HttpError("Conecta un buzón propio para responder por email (Campañas → Email).", 428, "email_not_connected");
    throw new HttpError(out.reason, out.suppressed ? 409 : 429, out.suppressed ? "email_suppressed" : "email_mailbox_busy");
  }
  await spendCredits(db, userId);
  if (!out.inbox) throw new HttpError("El correo salió pero no se pudo guardar en la bandeja.", 500);
  return out.inbox;
}

/**
 * Reacción con emoji desde la Bandeja (solo Meta directo). La API de WATI no
 * la permite (2026-10-01, docs/OMNICANAL.md): con un mensaje de WATI se
 * responde 410 como siempre.
 */
async function sendReaction(db: SupabaseClient, userId: string, id: string, emojiIn: unknown): Promise<Json> {
  if (!UUID_RE.test(id)) throw new HttpError("id inválido", 400);
  const emoji = String(emojiIn ?? "");
  if (!wati.isReactionEmoji(emoji)) throw new HttpError("Elige un solo emoji.", 400, "reaction_invalid");
  const { data: target } = await db.from("inbox_messages")
    .select("id, user_id, member_id, channel, provider, provider_message_id, contact_ref, campaign_id, enrollment_id, payload")
    .eq("id", id).eq("user_id", userId).maybeSingle();
  if (!target) throw new HttpError("El mensaje no existe o no es tuyo.", 404);
  const wamid = whatsapp.reactableWamid(target);
  if (!wamid) {
    throw new HttpError(
      target.provider === "wati"
        ? "WATI no permite reaccionar desde su API. Reacciona desde la bandeja de WATI."
        : "A este mensaje no se le puede reaccionar.",
      410, "reaction_unsupported",
    );
  }
  const { data: acc } = await db.from("channel_accounts").select("*").eq("user_id", userId).eq("provider", "meta").maybeSingle();
  if (!acc || acc.status !== "connected") throw new HttpError("WhatsApp no está conectado.", 428, "whatsapp_not_connected");
  const phone = whatsapp.digits(target.contact_ref);
  // Ventana de 24 h: una reacción es un mensaje de sesión como el texto.
  const { data: lastIn } = await db.from("inbox_messages").select("sent_at")
    .eq("user_id", userId).eq("channel", "whatsapp").eq("direction", "in")
    .in("contact_ref", whatsapp.phoneVariants(phone))
    .order("sent_at", { ascending: false }).limit(1).maybeSingle();
  if (!lastIn?.sent_at || Date.now() - Date.parse(lastIn.sent_at) > WHATSAPP_SESSION_MS) {
    throw new HttpError("La ventana de 24 h de WhatsApp está cerrada.", 409, "whatsapp_window_closed");
  }
  let sent: meta.SendOut;
  try { sent = await meta.sendReaction(whatsapp.metaCreds(acc), phone, wamid, emoji); }
  catch (e) { throw new HttpError("WhatsApp no aceptó la reacción: " + whatsapp.humanError(e), sendStatus(e), "whatsapp_send_failed"); }
  const { data: row, error } = await db.from("inbox_messages").insert({
    user_id: userId,
    member_id: target.member_id ?? null,
    channel: "whatsapp",
    provider: "meta",
    direction: "out",
    contact_ref: target.contact_ref,
    body: emoji || "Reacción quitada",
    provider_message_id: sent.wamid,
    status: "pending",
    sent_at: new Date().toISOString(),
    campaign_id: target.campaign_id ?? null,
    enrollment_id: target.enrollment_id ?? null,
    payload: { type: "reaction", emoji, reacts_to: wamid, reacts_to_id: target.id, wamid: sent.wamid, source: "inbox_reaction" },
  }).select("*").single();
  if (error) throw new HttpError("La reacción salió pero no se pudo guardar en la bandeja: " + error.message, 500);
  return row;
}

// ── Email (Apollo) ──────────────────────────────────────────────────────────

async function sendEmail(db: SupabaseClient, userId: string, member: Json, text: string, subjectIn: string, replyTo: Json | null = null): Promise<Json> {
  const email = String(member.email ?? "");
  if (!email || /email_not_unlocked/.test(email)) throw new HttpError("El lead no tiene email revelado.", 400, "member_without_email");
  const route = await emailRoute(db, userId, member, replyTo);
  if (route.mailbox) return await sendEmailFromMailbox(db, userId, member, text, subjectIn, route.thread, replyTo);
  // Credenciales, enrolamiento y último email nuestro (asunto por defecto e
  // in_response_to) son independientes: una sola espera en vez de tres.
  const [authRes, en, { data: lastOut }] = await Promise.all([
    apolloAuth.resolveApolloAuth(db, userId).then((a) => ({ a, e: null as unknown }), (e) => ({ a: null, e })),
    latestEnrollment(db, userId, member.id),
    db
      .from("inbox_messages")
      .select("provider_message_id, provider_conversation_id, payload, campaign_id")
      .eq("user_id", userId)
      .eq("member_id", member.id)
      .eq("channel", "email")
      .eq("direction", "out")
      .eq("provider", "apollo")
      .order("sent_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (!authRes.a) {
    const e = authRes.e;
    throw new HttpError("Email no está conectado.", e instanceof apolloAuth.ApolloError ? e.status : 503, "email_not_connected");
  }
  const auth: apolloAuth.ApolloAuth = authRes.a;
  // Nunca contestar con la key compartida de la beta: es el buzón de otra
  // cuenta de Apollo (la de la plataforma), no el del usuario.
  if (auth.mode === "platform") {
    throw new HttpError("Conecta tu cuenta de Apollo para responder por email desde tu buzón.", 403, "email_not_connected");
  }
  let subject = subjectIn.trim();
  if (!subject) {
    const prev = String(lastOut?.payload?.subject ?? "").trim();
    subject = prev ? (/^re:/i.test(prev) ? prev : "Re: " + prev) : "Re: nuestra conversación";
  }

  // Remitente: campaña del lead → cuenta por defecto del Apollo conectado → GET /email_accounts.
  let from: { id: string; email: string } | null = null;
  const campaignId = en?.campaign_id ?? lastOut?.campaign_id ?? null;
  if (campaignId) {
    const { data: camp } = await db.from("campaigns").select("sender").eq("id", campaignId).maybeSingle();
    if (camp?.sender?.email_account_id && camp?.sender?.email) from = { id: String(camp.sender.email_account_id), email: String(camp.sender.email) };
  }
  if (!from) {
    const def = apolloAuth.defaultEmailAccount(auth.emailAccounts);
    if (def) from = { id: def.id, email: def.email };
  }
  if (!from) {
    try {
      const def = apolloAuth.defaultEmailAccount(await apolloAuth.fetchEmailAccounts(auth.headers));
      if (def) from = { id: def.id, email: def.email };
    } catch (e) {
      console.warn("[inbox-send] email_accounts:", apolloAuth.humanError(e));
    }
  }
  if (!from) throw new HttpError("No hay una cuenta de email remitente conectada en Apollo.", 428, "email_sender_missing");

  try {
    // Contacto de Apollo.
    let contactId = String(en?.provider_refs?.apollo_contact_id || member.apollo_contact_id || "");
    if (!contactId) {
      const created = await apolloAuth.apolloCall(auth, "POST", "/contacts", {
        first_name: member.first_name || undefined,
        last_name: member.last_name || undefined,
        title: member.title || undefined,
        organization_name: member.company || undefined,
        email,
        website_url: member.company_domain ? "https://" + member.company_domain : undefined,
        label_names: ["Predictable"],
      });
      contactId = String(created?.contact?.id ?? "");
      if (!contactId) throw new HttpError("Apollo no devolvió el ID del contacto.", 502);
      await db.from("prospect_list_members").update({ apollo_contact_id: contactId }).eq("id", member.id);
    }
    const draftBody: Json = { contact_id: contactId, subject, body_html: bodyToHtml(text) };
    const inResponseTo = replyTo?.emailId || lastOut?.provider_message_id;
    if (inResponseTo) draftBody.in_response_to_emailer_message_id = inResponseTo;
    const draft = await apolloAuth.apolloCall(auth, "POST", "/emailer_messages", draftBody);
    const messageId = draft?.emailer_message?.id;
    if (!messageId) throw new HttpError("Apollo no devolvió el borrador del correo.", 502);
    const sent = await apolloAuth.apolloCall(auth, "POST", `/emailer_messages/${encodeURIComponent(String(messageId))}/send_now`, {
      id: messageId,
      send_from: { email_account_id: from.id, email: from.email },
    });
    const r = sent?.emailer_message || {};
    if (r.status === "failed" || r.not_sent_reason) {
      throw new HttpError("Apollo no envió el correo: " + (r.failure_reason || r.not_sent_reason || "motivo no informado"), 502, "email_send_failed");
    }
    const threadId = r.provider_thread_id || draft?.emailer_message?.provider_thread_id || lastOut?.provider_conversation_id || null;
    const [{ data: row, error }] = await Promise.all([db.from("inbox_messages").insert({
      user_id: userId,
      member_id: member.id,
      channel: "email",
      provider: "apollo",
      direction: "out",
      contact_ref: email,
      body: `Asunto: ${subject}\n\n${text}`,
      provider_message_id: String(messageId),
      provider_conversation_id: threadId ? String(threadId) : null,
      status: "sent",
      sent_at: new Date().toISOString(),
      campaign_id: campaignId,
      enrollment_id: en?.id ?? null,
      payload: { source: "inbox_reply", subject, provider_thread_id: threadId, from_email: from.email, apollo_mode: auth.mode, in_reply_to: inResponseTo ?? null, ...(replyTo ? { reply_to: replyTo.ref } : {}) },
    }).select("*").single().then((r) => r), spendCredits(db, userId)]);
    if (error) throw new HttpError("El correo salió pero no se pudo guardar en la bandeja: " + error.message, 500);
    return row;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof apolloAuth.ApolloError) {
      const code = e.status === 401 || e.status === 403 ? "email_reauth_required" : "email_send_failed";
      throw new HttpError(e.message, e.status >= 500 ? 502 : e.status === 401 || e.status === 403 ? 428 : 400, code);
    }
    throw e;
  }
}

// ── Medios (entrantes y salientes) ────────────────────────────────────────────

async function serveMedia(db: SupabaseClient, userId: string, id: string, cors: Record<string, string>, index = 0): Promise<Response> {
  if (!UUID_RE.test(id)) return json({ error: "id inválido" }, 400, cors);
  const { data: msg } = await db
    .from("inbox_messages")
    .select("id, channel, provider, direction, contact_ref, provider_message_id, sent_at, payload")
    .eq("id", id).eq("user_id", userId).maybeSingle();
  if (!msg) return json({ error: "El mensaje no existe o no es tuyo." }, 404, cors);
  const pl = msg.payload ?? {};
  const type = String(pl.type ?? "");
  if (msg.channel === "linkedin" && msg.provider === "unipile") return await serveLinkedinMedia(db, userId, msg, cors, index);
  if (msg.channel !== "whatsapp" || !["wati", "meta"].includes(msg.provider) || !wati.isMediaType(type)) {
    return json({ error: "not_media", message: "Este mensaje no trae un archivo." }, 400, cors);
  }
  if (msg.provider === "meta") return await serveMetaMedia(db, userId, msg, cors);
  const { data: acc } = await db.from("channel_accounts").select("status, secret, config").eq("user_id", userId).eq("provider", "wati").maybeSingle();
  if (!acc || acc.status !== "connected" || !acc.secret) {
    return json({ error: "whatsapp_not_connected", message: "Conecta WhatsApp para ver los archivos." }, 428, cors);
  }
  const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
  const pmid = String(msg.provider_message_id ?? "");
  let watiId: string | null = pl.wati_id ? String(pl.wati_id) : (pmid.startsWith("wati:") ? pmid.slice(5) : null);
  const fileName: string | null = pl.media_file ? String(pl.media_file) : null;

  let got: { bytes: Uint8Array<ArrayBuffer>; header: string | null } | null = null;
  let lastErr: unknown = null;
  const tryId = async (mid: string) => {
    try { got = await wati.getMediaByMessageId(creds, mid); } catch (e) { lastErr = e; }
  };
  if (watiId) await tryId(watiId);
  if (!got && fileName) {
    try { got = await wati.getMediaByFileName(creds, fileName); } catch (e) { lastErr = e; }
  }
  if (!got && !watiId) {
    // Fila vieja: buscar el id en el historial de WATI y recordarlo.
    try {
      watiId = await wati.findInboundMessageId(creds, msg.contact_ref, type, msg.sent_at, pmid.startsWith("wamid.") ? pmid : null, msg.direction === "out");
    } catch (e) { lastErr = e; }
    if (watiId) {
      await db.from("inbox_messages").update({ payload: { ...pl, media: true, wati_id: watiId } }).eq("id", msg.id).eq("user_id", userId);
      await tryId(watiId);
    }
  }
  if (!got) {
    const e = lastErr as { status?: number; message?: string } | null;
    console.error("[inbox-send] media", msg.id, e?.status, e?.message);
    const status = e?.status === 413 ? 413 : 404;
    return json({
      error: "media_unavailable",
      message: status === 413 ? "El archivo es demasiado grande para mostrarlo aquí: ábrelo en WATI." : "WATI no entregó este archivo (puede haber vencido): ábrelo en WATI.",
    }, status, cors);
  }
  const { bytes, header } = got as { bytes: Uint8Array<ArrayBuffer>; header: string | null };
  return new Response(bytes, {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": wati.sniffMediaType(bytes, type, header),
      "Cache-Control": "private, max-age=86400",
      "Access-Control-Expose-Headers": "Content-Type",
    },
  });
}

/**
 * Archivo de un mensaje de LinkedIn (cuenta propia, Unipile). Los adjuntos
 * vienen en el aviso; un mensaje viejo o uno que se envió desde aquí no los
 * trae, así que se leen del mensaje en Unipile y se recuerdan en el payload.
 */
async function serveLinkedinMedia(db: SupabaseClient, userId: string, msg: Json, cors: Record<string, string>, index: number): Promise<Response> {
  const env = unipile.unipileEnv();
  if (!env) return json({ error: "linkedin_not_connected", message: "LinkedIn no está configurado en la plataforma." }, 428, cors);
  const pl = msg.payload ?? {};
  const messageId = String(msg.provider_message_id ?? "");
  if (!messageId) return json({ error: "media_unavailable", message: "Este mensaje no se guardó con su id de LinkedIn: ábrelo en LinkedIn." }, 404, cors);
  let list: unipile.Attachment[] = Array.isArray(pl.attachments) ? pl.attachments : [];
  try {
    if (!list.length) {
      list = unipile.toAttachments((await unipile.getMessage(env, messageId))?.attachments);
      if (list.length) {
        await db.from("inbox_messages").update({ payload: { ...pl, type: pl.type || list[0].type, media: true, file_name: pl.file_name || list[0].name, attachments: list } })
          .eq("id", msg.id).eq("user_id", userId);
      }
    }
    const att = list[Math.max(0, Math.min(index, list.length - 1))];
    if (!att) return json({ error: "not_media", message: "LinkedIn no entregó el contenido de este mensaje: ábrelo en LinkedIn." }, 404, cors);
    const got = await unipile.getAttachment(env, messageId, att.id);
    return new Response(got.bytes, {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": att.mime || got.type || "application/octet-stream",
        "Cache-Control": "private, max-age=86400",
        "Access-Control-Expose-Headers": "Content-Type",
      },
    });
  } catch (e) {
    const st = (e as { status?: number })?.status;
    console.error("[inbox-send] linkedin media", msg.id, st, (e as Error)?.message);
    return json({
      error: "media_unavailable",
      message: st === 413 ? "El archivo es demasiado grande para mostrarlo aquí: ábrelo en LinkedIn." : "LinkedIn no entregó este archivo: ábrelo en LinkedIn.",
    }, st === 413 ? 413 : 404, cors);
  }
}

/**
 * Archivo de un WhatsApp de Meta: se pide la URL por el id del archivo
 * (webhook: vale 7 días; los que subimos: 30) y se baja con el token del
 * cliente. Vencido, Meta ya no lo entrega.
 */
async function serveMetaMedia(db: SupabaseClient, userId: string, msg: Json, cors: Record<string, string>): Promise<Response> {
  const pl = msg.payload ?? {};
  const mediaId = pl.meta_media_id ? String(pl.meta_media_id) : "";
  if (!mediaId) return json({ error: "media_unavailable", message: "Este archivo no se guardó con su id de WhatsApp: ábrelo en tu teléfono." }, 404, cors);
  const { data: acc } = await db.from("channel_accounts").select("status, secret, config").eq("user_id", userId).eq("provider", "meta").maybeSingle();
  if (!acc || acc.status !== "connected") {
    return json({ error: "whatsapp_not_connected", message: "Conecta WhatsApp para ver los archivos." }, 428, cors);
  }
  try {
    const { bytes, mime } = await meta.downloadMedia(whatsapp.metaSecret(acc).access_token, mediaId);
    return new Response(bytes, {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": wati.sniffMediaType(bytes, String(pl.type ?? ""), mime),
        "Cache-Control": "private, max-age=86400",
        "Access-Control-Expose-Headers": "Content-Type",
      },
    });
  } catch (e) {
    const status = whatsapp.errorStatus(e) === 413 ? 413 : 404;
    console.error("[inbox-send] meta media", msg.id, whatsapp.errorStatus(e), (e as Error)?.message);
    return json({
      error: "media_unavailable",
      message: status === 413 ? "El archivo es demasiado grande para mostrarlo aquí: ábrelo en tu teléfono." : "WhatsApp ya no entrega este archivo (los guarda unos días): ábrelo en tu teléfono.",
    }, status, cors);
  }
}

/** JSON, o multipart/form-data cuando la bandeja manda un archivo. undefined = cuerpo inválido. */
async function readBody(req: Request): Promise<Json> {
  try {
    if (/multipart\/form-data/i.test(req.headers.get("Content-Type") ?? "")) {
      const form = await req.formData();
      const out: Json = {};
      for (const [k, v] of form.entries()) out[k] = v;
      return out;
    }
    return await req.json();
  } catch {
    return undefined;
  }
}

// ── Handler ─────────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("Origin") ?? "*");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405, cors);

  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const [{ data: { user }, error: authErr }, body] = await Promise.all([
    createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(token),
    readBody(req),
  ]);
  if (authErr || !user) return json({ error: "Unauthorized" }, 401, cors);
  if (body === undefined) return json({ error: "Invalid JSON body" }, 400, cors);
  const db = svc();

  try {
    if (body?.action === "media") return await serveMedia(db, user.id, String(body.id ?? ""), cors, Number(body.index ?? 0) || 0);

    if (body?.action === "sync_wati") return json(await syncWati(db, user.id), 200, cors);

    if (body?.action === "sync_all") return json(await syncAll(db, user.id), 200, cors);

    if (body?.action === "mark_read") {
      const ids: string[] = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((id: string) => UUID_RE.test(id)).slice(0, 500);
      if (!ids.length) return json({ updated: 0 }, 200, cors);
      const { data, error } = await db
        .from("inbox_messages")
        .update({ read_at: new Date().toISOString() })
        .in("id", ids)
        .eq("user_id", user.id)
        .eq("direction", "in")
        .is("read_at", null)
        .select("id");
      if (error) throw new HttpError(error.message, 500);
      return json({ updated: data?.length ?? 0 }, 200, cors);
    }

    if (body?.action === "linkedin_invite") return json(await sendLinkedinInvite(db, user.id, String(body.member_id ?? ""), UUID_RE.test(String(body.account_id ?? "")) ? String(body.account_id) : ""), 200, cors);

    if (body?.action === "react") return json({ message: await sendReaction(db, user.id, String(body.id ?? ""), body.emoji) }, 200, cors);

    if (body?.action === "link_member") {
      const memberId = String(body.member_id ?? "");
      const channel = String(body.channel ?? "");
      const ref = String(body.contact_ref ?? "").trim().slice(0, 500);
      if (!UUID_RE.test(memberId)) return json({ error: "member_id inválido" }, 400, cors);
      if (!["whatsapp", "email", "linkedin"].includes(channel) || !ref) return json({ error: "channel y contact_ref son obligatorios" }, 400, cors);
      const { data: member } = await db.from("prospect_list_members").select("id").eq("id", memberId).eq("user_id", user.id).maybeSingle();
      if (!member) return json({ error: "El lead no existe o no es tuyo." }, 404, cors);
      const { data, error } = await db
        .from("inbox_messages")
        .update({ member_id: memberId })
        .eq("user_id", user.id)
        .eq("channel", channel)
        .in("contact_ref", channel === "whatsapp" && wati.digits(ref) ? wati.phoneVariants(ref) : [ref])
        .is("member_id", null)
        .select("id");
      if (error) throw new HttpError(error.message, 500);
      return json({ updated: data?.length ?? 0 }, 200, cors);
    }

    const channel = String(body?.channel ?? "");
    if (channel === "linkedin") {
      const liFile: File | null = body?.file instanceof File ? body.file : null;
      if (liFile && liFile.size > wati.SEND_FILE_MAX_BYTES) return json({ error: "linkedin_file_too_large", message: "Envía archivos de hasta 16 MB por LinkedIn." }, 413, cors);
      const row = await sendLinkedin(db, user.id, String(body?.member_id ?? ""), String(body?.contact_ref ?? "").trim().slice(0, 300), String(body?.body ?? "").replace(/\r\n/g, "\n").trim().slice(0, 8000),
        liFile ? { file: liFile, voice: String(body?.voice ?? "") === "1" } : null);
      if (!row) {
        return json({
          error: "linkedin_send_unavailable",
          message: "Dripify no permite enviar mensajes por API: copia la respuesta y pégala en el chat de LinkedIn, o conecta tu cuenta de LinkedIn en Campañas para responder desde aquí.",
        }, 501, cors);
      }
      return json({ message: row }, 200, cors);
    }
    if (channel !== "whatsapp" && channel !== "email") return json({ error: "channel debe ser whatsapp, email o linkedin" }, 400, cors);
    const memberId = String(body?.member_id ?? "");
    const contactRef = String(body?.contact_ref ?? "").trim().slice(0, 200);
    // 512 = tope de Meta para el nombre de una plantilla. Con 12 ninguna del
    // catálogo (px_hola_1_v3_<hash>_r2, welcome_message_v2…) coincidía nunca.
    const template = String(body?.template ?? "").trim().slice(0, 512);
    if (memberId && !UUID_RE.test(memberId)) return json({ error: "member_id inválido" }, 400, cors);
    if (!memberId && !(channel === "whatsapp" && wati.digits(contactRef))) return json({ error: "member_id inválido" }, 400, cors);
    let file: File | null = body?.file instanceof File ? body.file : null;
    if (file && channel !== "whatsapp") return json({ error: "Los archivos solo se envían por WhatsApp." }, 400, cors);
    const voice = !!file && String(body?.voice ?? "") === "1";
    // Chrome y Edge graban las notas de voz en WebM, que WhatsApp no acepta:
    // se cambia el contenedor a Ogg (mismo audio Opus, sin recodificar).
    if (file && isWebmAudio(file.type, file.name)) {
      if (file.size > wati.SEND_FILE_MAX_BYTES) {
        return json({ error: "whatsapp_file_too_large", message: "WhatsApp acepta audios de hasta 16 MB." }, 413, cors);
      }
      try {
        const ogg = webmOpusToOgg(new Uint8Array(await file.arrayBuffer()));
        const base = String(file.name || "nota-de-voz").replace(/\.[a-z0-9]+$/i, "") || "nota-de-voz";
        file = new File([ogg], `${base}.ogg`, { type: "audio/ogg" });
      } catch (e) {
        if (!(e instanceof WebmOpusError)) throw e;
        return json({ error: "whatsapp_file_invalid", message: e.message }, 400, cors);
      }
    }
    // Con archivo, `body` es el pie de foto (WhatsApp lo corta en 1024).
    const text = String(body?.body ?? "").replace(/\r\n/g, "\n").trim().slice(0, file ? 1024 : MAX_BODY);
    if (!text && !template && !file) return json({ error: "Escribe un mensaje." }, 400, cors);

    let member: Json | null = null;
    if (memberId) {
      const { data } = await db
        .from("prospect_list_members")
        .select("id, user_id, name, first_name, last_name, title, company, company_domain, email, phone, apollo_contact_id, contact_status")
        .eq("id", memberId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (!data) return json({ error: "El lead no existe o no es tuyo." }, 404, cors);
      member = data;
    }

    // Responder a un mensaje concreto (no aplica a plantillas ni archivos).
    const replyTo = body?.reply_to && !file && !template ? await loadReplyTo(db, user.id, String(body.reply_to)) : null;
    const row = channel === "whatsapp"
      ? await sendWhatsApp(db, user.id, member, contactRef, text, file ? "" : template, file, voice, replyTo)
      : await sendEmail(db, user.id, member, text, String(body?.subject ?? ""), replyTo);
    return json({ message: row }, 200, cors);
  } catch (err) {
    if (err instanceof HttpError) {
      return json({ error: err.code ?? err.message, message: err.message }, err.status, cors);
    }
    console.error("[inbox-send]", err);
    return json({ error: (err as Error)?.message ?? String(err) }, 500, cors);
  }
});

/**
 * Respuesta por LinkedIn desde la cuenta propia (Unipile). null = el usuario
 * no tiene la cuenta conectada (la bandeja sigue con copiar y pegar).
 * Responder a mano no cobra créditos (inbox_reply = 0) ni cuenta para los
 * topes del motor: lo escribe una persona, a su ritmo.
 */
async function sendLinkedin(db: SupabaseClient, userId: string, memberId: string, contactRef: string, text: string, out: unipile.OutFile | null = null): Promise<Json | null> {
  const env = unipile.unipileEnv();
  if (!env) return null;
  // Un usuario puede tener varias cuentas de LinkedIn: la respuesta sale de la
  // que lleva la conversación (más abajo); sin ninguna conectada, null.
  const rows = await liAccounts.loadAccounts(db, userId);
  const fallback = liAccounts.defaultAccount(rows);
  if (!fallback) return null;
  if (!text && !out) throw new HttpError("Escribe un mensaje.", 400);
  if (memberId && !UUID_RE.test(memberId)) throw new HttpError("member_id inválido", 400);
  let member: Json | null = null;
  if (memberId) {
    const { data } = await db.from("prospect_list_members").select("id, linkedin_url, contact_status").eq("id", memberId).eq("user_id", userId).maybeSingle();
    if (!data) throw new HttpError("El lead no existe o no es tuyo.", 404);
    member = data;
  }
  const profileUrl = canonicalLinkedinUrl(member?.linkedin_url) || canonicalLinkedinUrl(contactRef) || "";
  // El chat ya abierto con este contacto (de la bandeja o del enrolamiento).
  let q = db.from("inbox_messages").select("provider_conversation_id, campaign_id, enrollment_id, payload")
    .eq("user_id", userId).eq("channel", "linkedin").eq("provider", "unipile").not("provider_conversation_id", "is", null)
    .order("sent_at", { ascending: false }).limit(1);
  q = member ? q.eq("member_id", member.id) : q.eq("contact_ref", contactRef);
  const { data: lastRow } = await q.maybeSingle();
  let enrollment: Json | null = null;
  if (member) {
    const { data } = await db.from("campaign_enrollments").select("id, campaign_id, provider_refs").eq("user_id", userId).eq("member_id", member.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    enrollment = data ?? null;
  }
  // La cuenta de la conversación: la del último mensaje del chat; si no hay,
  // la que contactó al lead en su campaña; si esa ya no está, la principal
  // (y entonces el chat anterior no sirve: era de la otra cuenta).
  const usable = rows.filter(liAccounts.isUsable);
  const ownerOf = (accountId: unknown) => usable.find((a) => liAccounts.belongsTo(accountId, a, rows)) ?? null;
  const chatOwner = lastRow ? ownerOf(lastRow.payload?.account_id) : null;
  const enOwner = enrollment?.provider_refs?.unipile_provider_id ? ownerOf(enrollment.provider_refs.unipile_account_id) : null;
  const acc: Json = chatOwner ?? enOwner ?? fallback;
  let chatId: string | null = chatOwner && chatOwner.id === acc.id ? lastRow?.provider_conversation_id ?? null : null;
  if (!chatId && enOwner && enOwner.id === acc.id && enrollment?.provider_refs?.unipile_chat_id) chatId = String(enrollment.provider_refs.unipile_chat_id);
  const block = activeBlock(acc.config);
  if (block) throw new HttpError(block.reason + (block.until ? "" : " Vuelve a conectar tu cuenta de LinkedIn en Canales → LinkedIn."), 409, "linkedin_blocked");
  let messageId: string | null = null;
  try {
    if (chatId) {
      messageId = (await unipile.messageChat(env, chatId, text, out)).messageId;
    } else {
      if (!profileUrl) throw new HttpError("El contacto no tiene URL de LinkedIn ni un chat abierto.", 400);
      const profile = await unipile.resolveUser(env, acc.secret, profileUrl);
      if (!profile.firstDegree) throw new HttpError("No son contactos en LinkedIn: LinkedIn solo deja escribirle a un contacto. Envíale una invitación desde una campaña.", 409, "linkedin_not_connected");
      const r = await unipile.messageUser(env, acc.secret, profile.providerId, text, out);
      chatId = r.chatId; messageId = r.messageId;
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(unipile.humanError(e), unipile.classifyError(e) === "transient" ? 502 : 409, "linkedin_send_failed");
  }
  const { data: row, error } = await db.from("inbox_messages").insert({
    user_id: userId, member_id: member?.id ?? null, channel: "linkedin", provider: "unipile", direction: "out",
    // Sin lead en una lista, la bandeja agrupa por contact_ref tal cual: se
    // guarda el mismo que trajo la conversación (el del aviso de Unipile), no
    // la URL normalizada, o la respuesta aparecía en otra conversación.
    contact_ref: (member ? profileUrl || contactRef : contactRef || profileUrl) || null, body: text || (out ? linkedinFileLabel(out) : ""), provider_message_id: messageId, provider_conversation_id: chatId,
    status: "sent", sent_at: new Date().toISOString(),
    campaign_id: lastRow?.campaign_id ?? enrollment?.campaign_id ?? null, enrollment_id: lastRow?.enrollment_id ?? enrollment?.id ?? null,
    payload: { source: "inbox", chat_id: chatId, account_id: acc.id, ...(out ? { type: linkedinFileKind(out), media: true, file_name: out.file.name || null, voice: !!out.voice } : {}) },
  }).select("*").single();
  if (error) throw new HttpError(error.message, 500);
  return row;
}

/**
 * Invitación de LinkedIn a un lead de Listas, desde la cuenta propia
 * (Unipile). Siempre sin nota (la nota es de LinkedIn Premium, decisión del
 * dueño 2026-11-04). Cobra lo mismo que un envío de campaña (linkedin_send,
 * decisión del dueño 2026-11-09). Mismos topes diarios y semanales que el motor; el
 * espaciado de 2–8 min no aplica porque la manda una persona con un clic.
 */
async function sendLinkedinInvite(db: SupabaseClient, userId: string, memberId: string, accountId = ""): Promise<Json> {
  if (!UUID_RE.test(memberId)) throw new HttpError("member_id inválido", 400);
  const env = unipile.unipileEnv();
  if (!env) throw new HttpError("El envío desde tu cuenta de LinkedIn no está habilitado en la plataforma.", 428, "linkedin_not_configured");
  // Con varias cuentas de LinkedIn: la que elige el usuario; sin elegir, la principal.
  const rows = await liAccounts.loadAccounts(db, userId);
  const acc: Json | null = accountId
    ? rows.find((r) => String(r.id) === accountId && liAccounts.isUsable(r)) ?? null
    : liAccounts.defaultAccount(rows);
  if (!acc) {
    throw new HttpError(accountId && liAccounts.defaultAccount(rows)
      ? "Esa cuenta de LinkedIn ya no está conectada. Elige otra o vuelve a conectarla en Canales → LinkedIn."
      : "Conecta tu cuenta de LinkedIn en Canales → LinkedIn para enviar invitaciones desde Predictable.", 428, "linkedin_account_required");
  }
  const now = new Date();
  const block = activeBlock(acc.config, now);
  if (block) throw new HttpError(block.reason + (block.until ? "" : " Vuelve a conectar tu cuenta de LinkedIn en Canales → LinkedIn."), 409, "linkedin_blocked");
  const { data: member } = await db.from("prospect_list_members")
    .select("id, linkedin_url, email, phone, company_domain, contact_status")
    .eq("id", memberId).eq("user_id", userId).maybeSingle();
  if (!member) throw new HttpError("El lead no existe o no es tuyo.", 404);
  const url = canonicalLinkedinUrl(member.linkedin_url);
  if (!url) throw new HttpError("El lead no tiene una URL de LinkedIn válida.", 400, "linkedin_url_missing");
  // «No contactar»: si la lista no se puede leer, no se envía a ciegas.
  const sup = await suppression.isSuppressed(db, userId, "linkedin", suppression.contactOfMember(member));
  if (sup.error) throw new HttpError("No pudimos revisar tu lista «No contactar». Intenta de nuevo en unos minutos.", 503, "suppression_unavailable");
  if (sup.suppressed) throw new HttpError(sup.reason || "Este lead está en tu lista «No contactar» para LinkedIn.", 409, "suppressed");
  // Topes de la cuenta (los mismos eventos que cuenta campaign-run).
  const sent = await liAccounts.sendCounts(db, userId, acc, rows, now);
  const counts: liLimits.SendCounts = { invitesDay: sent.invitesDay, invitesWeek: sent.invitesWeek, messagesDay: 0, lastSendAt: null };
  const limits = liLimits.effectiveLimits(acc.config, acc.config?.connected_at, now);
  const p = liLimits.pace("invite", counts, limits, now, 0);
  if (!p.ok) throw new HttpError(p.reason, 429, "linkedin_limit");

  // 1 crédito por invitación enviada, igual que un envío de campaña: se
  // reserva antes de tocar LinkedIn y se devuelve si no sale (ya eran
  // contactos, invitación pendiente o error).
  if (!(await reserveCredits(db, userId, LINKEDIN_SEND_COST))) {
    throw new HttpError(`No tienes créditos suficientes: enviar una invitación de LinkedIn cuesta ${LINKEDIN_SEND_COST} crédito.`, 402, "insufficient_credits");
  }
  let profile: unipile.UnipileUser;
  let invitationId: string | null = null;
  try {
    profile = await unipile.resolveUser(env, acc.secret, url);
    if (!profile.providerId) throw new HttpError("LinkedIn no encontró el perfil del lead.", 404, "linkedin_profile_not_found");
    if (profile.firstDegree || profile.invitationPending) {
      await settleReservation(db, userId, LINKEDIN_SEND_COST, 0, "linkedin_send");
      return { status: profile.firstDegree ? "already_connected" : "pending", charged: 0 };
    }
    invitationId = (await unipile.invite(env, acc.secret, profile.providerId, "")).invitationId;
  } catch (e) {
    await settleReservation(db, userId, LINKEDIN_SEND_COST, 0, "linkedin_send");
    if (e instanceof HttpError) throw e;
    throw await linkedinAccountError(db, acc, e, now);
  }
  await settleReservation(db, userId, LINKEDIN_SEND_COST, LINKEDIN_SEND_COST, "linkedin_send");
  const at = now.toISOString();
  await db.from("campaign_events").insert({
    user_id: userId, member_id: member.id, channel: "linkedin", type: "connection_sent",
    provider_message_id: invitationId, detail: "Solicitud de conexión enviada desde Listas (sin nota).",
    payload: { via: "unipile", source: "manual", provider_id: profile.providerId, account_id: acc.id },
  });
  if (["no_contactado", "en_campana"].includes(member.contact_status)) {
    await db.from("prospect_list_members").update({ contact_status: "conexion_enviada", status_changed_at: at }).eq("id", member.id);
  }
  return { status: "sent", charged: LINKEDIN_SEND_COST };
}

/**
 * Error de Unipile al invitar a mano. Lo que es de la CUENTA (desconectada,
 * límite de LinkedIn, ritmo de la API) sella config.send_block igual que el
 * motor, para que las campañas también se detengan; lo del lead solo se dice.
 */
async function linkedinAccountError(db: SupabaseClient, acc: Json, e: unknown, now: Date): Promise<HttpError> {
  const cls = unipile.classifyError(e);
  const msg = unipile.humanError(e);
  if (cls === "account" || cls === "limit" || cls === "throttle") {
    const ue = e as unipile.UnipileError;
    const at = now.toISOString();
    const block: Json = { reason: msg, code: ue?.type || cls, status: ue?.status ?? null, detail: String(ue?.message ?? "").slice(0, 240), at };
    const set: Json = { send_block: block };
    if (cls === "limit") {
      block.until = new Date(now.getTime() + liLimits.LINKEDIN_LIMITS.limit_block_ms).toISOString();
      set.last_limited_at = at;
    } else if (cls === "throttle") {
      block.until = new Date(now.getTime() + liLimits.LINKEDIN_LIMITS.throttle_block_ms).toISOString();
    }
    await patchChannelConfig(db, acc.id, set);
    if (cls === "account") await db.from("channel_accounts").update({ status: "error", last_error: msg }).eq("id", acc.id);
    return new HttpError(msg, 409, "linkedin_blocked");
  }
  return new HttpError(msg, cls === "transient" || cls === "session" ? 502 : 409, "linkedin_send_failed");
}

function linkedinFileKind(out: unipile.OutFile): string {
  const t = String(out.file.type || "").toLowerCase();
  if (out.voice) return "voice";
  if (/^image\//.test(t)) return "image";
  if (/^video\//.test(t)) return "video";
  if (/^audio\//.test(t)) return "audio";
  return "document";
}
function linkedinFileLabel(out: unipile.OutFile): string {
  return ({ image: "📷 Foto", video: "🎬 Video", audio: "🎤 Audio", voice: "🎤 Audio", document: "📄 Documento" } as Record<string, string>)[linkedinFileKind(out)];
}

/** Un pase de sincronización del historial de WATI para la cuenta del usuario. */
const WATI_SYNC_COOLDOWN_MS = 2 * 60 * 1000;
/**
 * «Sincronizar todo»: WhatsApp aquí mismo y, en paralelo, email y LinkedIn
 * llamando a campaign-run (que es quien sabe leer Apollo y Dripify) con la
 * service role y `sync_user`. Cada canal falla por separado: uno caído no
 * impide los otros.
 */
async function syncAll(db: SupabaseClient, userId: string): Promise<Json> {
  const fnUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/campaign-run`;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const [wati, rest, mbx] = await Promise.all([
    syncWati(db, userId).catch((e) => ({ inserted: 0, error: String((e as Error)?.message ?? e).slice(0, 200) } as Json)),
    fetch(fnUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` },
      body: JSON.stringify({ sync_user: userId }),
    }).then(async (r) => (r.ok ? await r.json() : { email: 0, linkedin: 0, errors: { email: `HTTP ${r.status}`, linkedin: `HTTP ${r.status}` } }))
      .catch((e) => ({ email: 0, linkedin: 0, errors: { email: String(e?.message ?? e).slice(0, 200), linkedin: String(e?.message ?? e).slice(0, 200) } })),
    // Buzones propios (respuestas y rebotes): solo los de este usuario, ya.
    fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/mailbox-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` },
      body: JSON.stringify({ sync_user: userId }),
    }).then(async (r) => (r.ok ? await r.json() : { replies: 0, bounces: 0 })).catch(() => ({ replies: 0, bounces: 0 })),
  ]);
  const errors = { ...(rest.errors ?? {}) };
  if (Array.isArray(mbx?.errors) && mbx.errors.length) errors.email = [errors.email, ...mbx.errors].filter(Boolean).join(" · ").slice(0, 300);
  return { whatsapp: wati, email: (rest.email ?? 0) + (mbx?.replies ?? 0) + (mbx?.bounces ?? 0), linkedin: rest.linkedin ?? 0, errors };
}

async function syncWati(db: SupabaseClient, userId: string): Promise<Json> {
  const { data: acc } = await db.from("channel_accounts").select("id, user_id, status, secret, config").eq("user_id", userId).eq("provider", "wati").maybeSingle();
  if (!acc || acc.status !== "connected") {
    // WhatsApp directo con Meta no necesita esta red de seguridad: Meta
    // reintenta sus webhooks hasta 7 días (y no hay API de historial).
    const { data: m } = await db.from("channel_accounts").select("id").eq("user_id", userId).eq("provider", "meta").eq("status", "connected").maybeSingle();
    if (m) return { conversations: 0, inserted: 0, pending: 0, error: null, at: new Date().toISOString(), provider: "meta" };
    return { conversations: 0, inserted: 0, pending: 0, error: "WhatsApp no está conectado.", at: null };
  }
  const last = acc.config?.history_sync;
  if (last?.at && Date.now() - Date.parse(last.at) < WATI_SYNC_COOLDOWN_MS) return { ...last, cached: true };
  const started = Date.now();
  const r = await syncWatiHistory(db, acc, started + 60_000, Number(last?.next) || 0);
  const stamp = { ...r, at: new Date().toISOString(), ms: Date.now() - started, by: "inbox" };
  // Solo la clave history_sync: el webhook pudo sellar send_block o
  // config.webhook mientras tanto.
  await patchChannelConfig(db, acc.id, { history_sync: stamp });
  return stamp;
}
