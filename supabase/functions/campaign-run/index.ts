/**
 * campaign-run — Supabase Edge Function (motor de campañas omnicanal)
 *
 * La llama pg_cron cada minuto (mismo patrón que los jobs del Intelligence
 * Hub) con la service-role key:
 *   Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>
 *
 * Qué hace en cada corrida:
 *  1. Libera enrolamientos que un run anterior dejó en `processing` > 10 min.
 *  2. Toma los enrolamientos `active` con next_run_at vencido y los reclama
 *     uno a uno con UPDATE … WHERE status = 'active' (atómico: dos runs
 *     solapados nunca envían dos veces el mismo paso).
 *  3. Para cada uno evalúa el nodo pendiente de la cadencia. La cadencia vive
 *     en `campaigns.flow` (grafo: ver _shared/campaign-flow.ts); una campaña
 *     sin nodos cierra el enrolamiento (campaign_steps ya no existe).
 *       • la campaña sigue activa (si está pausada, se suelta sin ejecutar);
 *       • CONDICIÓN → se evalúa UNA vez (aceptó conexión, leyó WhatsApp,
 *         abrió email, tiene teléfono/email/LinkedIn), se registra `branched`
 *         y el lead entra a la rama Sí o No sin espera;
 *       • ACCIÓN → ventana horaria y días en la zona horaria de la campaña
 *         (si está fuera, next_run_at pasa al próximo inicio de ventana),
 *         tope diario del canal (si se alcanzó, se reintenta en una hora) y
 *         se ejecuta el canal:
 *           whatsapp  → Meta directo (Cloud API, Embedded Signup) o WATI,
 *                       por el adaptador _shared/whatsapp.ts: la plantilla
 *                       aprobada que eligió el paso o mensaje libre (solo con
 *                       sesión abierta: el lead escribió en las últimas 24 h).
 *                       Con Meta, un número en rojo retiene la campaña
 *                       (protección de calidad, desactivable).
 *           email     → Apollo: emailer_messages + send_now desde la cuenta
 *                       remitente de la campaña (mensaje individual, no
 *                       secuencia: así cada lead recibe SU texto), o los
 *                       buzones propios del usuario si la campaña o el canal
 *                       eligieron `mailboxes` (Gmail / Microsoft 365 / SMTP,
 *                       con rotación, tope por buzón, mismo hilo y
 *                       List-Unsubscribe; ver _shared/mailbox-send.ts). Una
 *                       dirección que rebotó en duro desde un buzón se omite
 *                       con cualquiera de los dos.
 *           linkedin_connect / linkedin_message → Dripify: sube el perfil del
 *                       lead a la campaña de Dripify elegida en el paso
 *                       (settings.dripify_campaign_id) o a la diseñada en
 *                       Predictable (settings.linkedin_campaign_id →
 *                       linkedin_campaigns); si aún no está vinculada, se
 *                       relee la lista de campañas de Dripify y se vincula
 *                       sola por nombre. Cada campaña de Dripify hace UNA
 *                       cosa: la de `linkedin_connect` solo manda la
 *                       invitación y la de `linkedin_message` solo manda un
 *                       mensaje (que sale únicamente si el lead ya aceptó la
 *                       conexión). Así la cadencia la decide este motor y una
 *                       respuesta por otro canal la detiene de verdad: una
 *                       campaña de Dripify con su secuencia completa seguiría
 *                       sola. El lead puede estar en varias campañas de
 *                       Dripify a la vez → provider_refs.dripify_uploads.
 *         Un lead SIN el dato del canal (teléfono, email o URL de LinkedIn)
 *         no detiene la cadencia: el paso se omite con evento `skipped` y el
 *         lead sigue con el siguiente paso. Un rechazo del proveedor en un
 *         envío concreto (número sin WhatsApp, Apollo no envió, Dripify no
 *         aceptó el perfil) tampoco: evento `failed` y se sigue.
 *         El contenido "IA" de un paso sale de `campaign_messages` (un
 *         mensaje por lead y por paso de ESTA campaña, generado por el pase
 *         "preparar" con el ángulo y las instrucciones del paso); si la
 *         campaña pide revisión, espera a que esté `approved`.
 *       • la espera del siguiente nodo se cuenta desde la acción que acaba de
 *         terminar (after_prev) o sale junto con ella (with_prev).
 *  4. Pase "preparar": genera con generate-outreach (modo step) los mensajes
 *     IA de los pasos que vencen en las próximas 24 h y aún no tienen texto.
 *  5. Sincroniza con Dripify (cada 15 min por cuenta): conexión enviada /
 *     aceptada / respondió.
 *  6. Sincroniza con Apollo (cada 15 min por email enviado, 14 días): abierto
 *     → evento `opened`; respondió → detiene la cadencia; rebotó → `failed`.
 *
 * Regla de parada (fija): una respuesta por cualquier canal, la baja o la
 * detención manual cierran el enrolamiento. Las respuestas de WhatsApp y
 * LinkedIn las registran los webhooks; las de email, el pase 6.
 *
 * Credenciales de Apollo (email): la del usuario si conectó su Apollo por
 * OAuth (channel_accounts.provider = 'apollo', ver _shared/apollo-auth.ts);
 * si no, la key compartida APOLLO_API_KEY (fallback de la beta).
 * LinkedIn por Dripify no tiene tope diario: el ritmo lo decide Dripify
 * (Activity Control), así que daily_caps.linkedin se ignora aunque exista.
 * LinkedIn desde la cuenta propia (Unipile, `settings.linkedin_via =
 * "unipile"`, 2026-10-17) SÍ tiene topes por cuenta (20 invitaciones/día,
 * 100/semana, 50 mensajes/día, 2–8 min entre envíos, a la mitad en
 * calentamiento: _shared/linkedin-limits.ts): el motor manda la invitación o
 * el mensaje con el texto del paso y cobra 1 crédito por envío.
 * Las filas de inbox_messages llevan campaign_id / enrollment_id para la
 * bandeja de Respuestas; el texto de una respuesta por email se intenta leer
 * del hilo de Gmail (gmail_accounts) porque Apollo nunca lo entrega.
 *
 * Secretos requeridos: SUPABASE_* (plataforma) y APOLLO_API_KEY (fallback de
 * email). Opcionales: APOLLO_OAUTH_CLIENT_ID/SECRET, GOOGLE_CLIENT_ID/SECRET.
 */

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import * as wati from "../_shared/wati.ts";
import * as whatsapp from "../_shared/whatsapp.ts";
import * as meta from "../_shared/meta-whatsapp.ts";
import { patchChannelConfig } from "../_shared/channel-config.ts";
import * as watiHistory from "../_shared/wati-history.ts";
import { reconcileWatiReceipts } from "../_shared/wati-receipts.ts";
import * as phoneLines from "../_shared/phone-lines.ts";
import * as waReach from "../_shared/wa-reachability.ts";
import * as dripify from "../_shared/dripify.ts";
import * as unipile from "../_shared/unipile.ts";
import * as liAccounts from "../_shared/linkedin-accounts.ts";
import * as liLimits from "../_shared/linkedin-limits.ts";
import * as channelGuard from "../_shared/channel-guard.ts";
import * as flowLib from "../_shared/campaign-flow.ts";
import * as apolloAuth from "../_shared/apollo-auth.ts";
import * as gmail from "../_shared/gmail.ts";
import { hardBounceOf, loadEmailSettings, MailboxError, sendViaMailboxes } from "../_shared/mailbox-send.ts";
import type { EmailSettings } from "../_shared/mailbox-send.ts";
import { resolveEmailProvider } from "../_shared/mailbox-rotation.ts";
import * as suppression from "../_shared/suppression.ts";
import * as contactRules from "../_shared/contact-rules.ts";
import { CREDIT_COSTS } from "../_shared/credit-costs.ts";
import * as credits from "../_shared/credits.ts";
import { bookingUrl, PUBLIC_APP_URL } from "../_shared/booking.ts";
import { countryOfE164, toE164 } from "../_shared/telephony/phone.ts";
import { checkDoNotCall } from "../_shared/telephony/dnc.ts";
import { aiColumnMatches, aiColumnPending } from "../_shared/ai-columns.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const BATCH = 60;
const STALE_PROCESSING_MS = 10 * 60 * 1000;
const WHATSAPP_SESSION_MS = 24 * 60 * 60 * 1000;
// 1 crédito por LEAD que entra a una campaña, cobrado en su primer envío
// real y una sola vez por enrolamiento: cubre todos sus envíos (el envío sale
// por el WATI, Apollo o Dripify del cliente y no nos cuesta). Tarifario en
// _shared/credit-costs.ts (campaign_lead) ↔ js/credit-costs.js.
const CAMPAIGN_LEAD_COST = CREDIT_COSTS.campaign_lead;
// LinkedIn desde la cuenta propia: la plataforma paga Unipile por cuenta.
const LINKEDIN_SEND_COST = CREDIT_COSTS.linkedin_send;
const UNIPILE_SYNC_MS = 15 * 60 * 1000;
const PREPARE_AHEAD_MS = 24 * 60 * 60 * 1000; // generar mensajes IA con este adelanto
const PREPARE_BATCH = 12;                      // generaciones por corrida (cada una tarda ~10-30 s)
const PREPARE_BUDGET_MS = 90 * 1000;           // tiempo máximo del pase por corrida
const EMAIL_SYNC_EVERY_MS = 15 * 60 * 1000;
const EMAIL_SYNC_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const EMAIL_SYNC_BATCH = 40;
/** Respuestas por email sin texto: se reintenta leerlas de Gmail cada 30 min durante 30 días. */
const EMAIL_BACKFILL_EVERY_MS = 30 * 60 * 1000;
const EMAIL_BACKFILL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function jwtRole(token: string): string | null {
  try {
    const payload = token.split(".")[1] ?? "";
    const decoded = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof decoded?.role === "string" ? decoded.role : null;
  } catch (_) {
    return null;
  }
}

// ── Ventana horaria ─────────────────────────────────────────────────────────

function localParts(date: Date, timeZone: string): { hour: number; isoDay: number; minute: number } {
  let tz = timeZone || "America/Lima";
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", weekday: "short", hour12: false });
  } catch {
    tz = "America/Lima";
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", weekday: "short", hour12: false });
  }
  const parts = fmt.formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const wd = get("weekday");
  const isoDay = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[wd] ?? 1;
  return { hour, isoDay, minute };
}

/**
 * ¿Se puede enviar ahora? Si no, devuelve cuándo volver a intentar
 * (avanza de hora en hora hasta caer dentro de la ventana; máximo 8 días).
 */
function windowCheck(campaign: Json, now: Date): { ok: boolean; retryAt: Date | null } {
  const start = Number(campaign.send_start_hour ?? 9);
  const end = Number(campaign.send_end_hour ?? 18);
  const days: number[] = Array.isArray(campaign.send_days) && campaign.send_days.length ? campaign.send_days.map(Number) : [1, 2, 3, 4, 5];
  const inside = (d: Date) => {
    const p = localParts(d, campaign.timezone);
    return days.includes(p.isoDay) && p.hour >= start && p.hour < end;
  };
  if (inside(now)) return { ok: true, retryAt: null };
  const probe = new Date(now.getTime());
  probe.setUTCMinutes(0, 0, 0);
  for (let i = 0; i < 24 * 8; i++) {
    probe.setTime(probe.getTime() + 60 * 60 * 1000);
    if (inside(probe)) return { ok: false, retryAt: new Date(probe.getTime() + 2 * 60 * 1000) };
  }
  return { ok: false, retryAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) };
}

// ── Plantillas de texto ─────────────────────────────────────────────────────

function firstName(m: Json): string {
  const f = String(m?.first_name ?? "").trim();
  if (f) return f;
  return String(m?.name ?? "").trim().split(/\s+/)[0] || "";
}

function fill(text: string, m: Json, sender: Json, agenda = ""): string {
  const map: Record<string, string> = {
    link_agenda: agenda,
    nombre: firstName(m), name: firstName(m),
    empresa: String(m?.company ?? ""), company: String(m?.company ?? ""),
    cargo: String(m?.title ?? ""), title: String(m?.title ?? ""),
    remitente: String(sender?.name ?? ""), mi_empresa: String(sender?.company ?? ""),
  };
  return String(text ?? "").replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_, k) => map[String(k).toLowerCase()] ?? "");
}

// ── {{link_agenda}} ─────────────────────────────────────────────────────────
// El enlace a la agenda del usuario (agenda.html) con la referencia opaca del
// lead: si agenda, la edge function `booking` detiene la cadencia y lo pasa a
// «reunión agendada». Sin agenda activa el paso se retiene (no sale un
// mensaje con un hueco donde iba el enlace).

const AGENDA_RE = /\{\{\s*link_agenda\s*\}\}/i;
const AGENDA_OFF = "Este paso usa {{link_agenda}} y tu agenda no está activa: actívala en Ventas → Agenda.";

async function agendaLink(ctx: Ctx, userId: string, m: Json): Promise<string> {
  if (!ctx.agendaByUser.has(userId)) {
    const { data } = await ctx.db.from("booking_pages").select("slug, enabled").eq("user_id", userId).maybeSingle();
    ctx.agendaByUser.set(userId, data?.enabled ? String(data.slug) : null);
  }
  const slug = ctx.agendaByUser.get(userId);
  if (!slug) return "";
  const base = (Deno.env.get("PUBLIC_APP_URL") ?? "").trim() || PUBLIC_APP_URL;
  return bookingUrl(base, slug, m?.booking_ref ? String(m.booking_ref) : null);
}

/** Reemplaza {{link_agenda}} (también en el texto IA); hold si no hay agenda activa. */
async function withAgenda(ctx: Ctx, en: Json, m: Json, ...texts: string[]): Promise<string> {
  if (!texts.some((t) => AGENDA_RE.test(t || ""))) return "";
  const link = await agendaLink(ctx, en.user_id, m);
  if (!link) throw new StepError(AGENDA_OFF, "hold");
  return link;
}

function bodyToHtml(text: string): string {
  const esc = String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const paras = esc.split(/\n{2,}/).map((p) => p.replace(/\n/g, "<br>"));
  return paras.filter((p) => p.length).map((p) => "<p>" + p + "</p>").join("") || "<p></p>";
}

function hasEmail(m: Json): boolean {
  return !!m?.email && !/email_not_unlocked/.test(String(m.email));
}

// ── Apollo (email) ──────────────────────────────────────────────────────────

function apollo(auth: apolloAuth.ApolloAuth, endpoint: string, body: Json): Promise<Json> {
  return apolloAuth.apolloCall(auth, "POST", endpoint, body);
}

async function ensureApolloContact(db: SupabaseClient, auth: apolloAuth.ApolloAuth, m: Json): Promise<string> {
  if (m.apollo_contact_id) return String(m.apollo_contact_id);
  const data = await apollo(auth, "/contacts", {
    first_name: m.first_name || undefined,
    last_name: m.last_name || undefined,
    title: m.title || undefined,
    organization_name: m.company || undefined,
    email: m.email || undefined,
    website_url: m.company_domain ? "https://" + m.company_domain : undefined,
    label_names: ["Predictable"],
  });
  const id = data?.contact?.id;
  if (!id) throw new Error("Apollo no devolvió el ID del contacto.");
  await db.from("prospect_list_members").update({ apollo_contact_id: String(id) }).eq("id", m.id);
  return String(id);
}

interface ApolloSendResult { messageId: string; contactId: string; threadId: string | null; fromEmail: string; }

/**
 * Borrador + send_now. La cuenta remitente es la de la campaña; si la campaña
 * no la fijó y el usuario conectó su Apollo, se usa su cuenta por defecto.
 */
async function sendApolloEmail(db: SupabaseClient, auth: apolloAuth.ApolloAuth, m: Json, sender: Json, subject: string, body: string): Promise<ApolloSendResult> {
  if (!hasEmail(m)) throw new Error("El lead no tiene email revelado.");
  let from = sender?.email_account_id && sender?.email ? { id: String(sender.email_account_id), email: String(sender.email) } : null;
  if (!from) {
    const def = apolloAuth.defaultEmailAccount(auth.emailAccounts);
    if (def) from = { id: def.id, email: def.email };
  }
  if (!from) throw new Error("La campaña no tiene cuenta remitente de email.");
  const contactId = await ensureApolloContact(db, auth, m);
  const draft = await apollo(auth, "/emailer_messages", { contact_id: contactId, subject, body_html: bodyToHtml(body) });
  const messageId = draft?.emailer_message?.id;
  if (!messageId) throw new Error("Apollo no devolvió el borrador del correo.");
  const sent = await apollo(auth, `/emailer_messages/${encodeURIComponent(messageId)}/send_now`, {
    id: messageId,
    send_from: { email_account_id: from.id, email: from.email },
  });
  const r = sent?.emailer_message || {};
  if (r.status === "failed" || r.not_sent_reason) {
    throw new Error("Apollo no envió el correo: " + (r.failure_reason || r.not_sent_reason || "motivo no informado"));
  }
  const threadId = r.provider_thread_id || draft?.emailer_message?.provider_thread_id || null;
  return { messageId: String(messageId), contactId, threadId: threadId ? String(threadId) : null, fromEmail: from.email };
}

// ── Motor ───────────────────────────────────────────────────────────────────

interface Ctx {
  db: SupabaseClient;
  now: Date;
  watiByUser: Map<string, Json | null>;
  dripifyByUser: Map<string, Json | null>;
  dripifyCampaignsByUser: Map<string, dripify.DripifyCampaign[] | null>;
  unipileByUser: Map<string, Json[]>;
  liCounts: Map<string, liLimits.SendCounts>; // envíos nativos de LinkedIn por CUENTA (ritmo)
  apolloByUser: Map<string, apolloAuth.ApolloAuth | null>;
  gmailByUser: Map<string, { token: string; email: string } | null>;
  emailSettingsByUser: Map<string, EmailSettings>;
  sentToday: Map<string, number>; // `${user}:${channel}` → envíos en 24 h
  watiProbed: Set<string>; // usuarios con bloqueo de cuenta vencido que ya mandaron su envío de prueba en esta corrida
  templateProbed: Set<string>; // `${user}:${plantilla}` con marca de falla vencida que ya mandó su envío de prueba
  campaignCache: Map<string, Json | null>;
  agendaByUser: Map<string, string | null>; // slug de la agenda activa (null = sin agenda)
}

/** Lo que el ejecutor necesita de un paso del grafo. */
interface StepLike {
  channel: string;
  content_kind: string;
  subject?: string | null;
  body?: string | null;
  settings?: Json;
  position: number;
  node_id: string | null;
  angle?: string | null;
}

function stepFromNode(flow: flowLib.Flow, node: flowLib.ActionNode): StepLike {
  return {
    channel: node.channel,
    content_kind: flowLib.legacyKind(node),
    subject: node.content.subject ?? null,
    body: node.content.body ?? null,
    settings: node.settings ?? {},
    position: Math.max(0, flowLib.ordinal(flow, node.id)),
    node_id: node.id,
    angle: node.content.angle ?? null,
  };
}

/** Credencial de Apollo del usuario (OAuth propio o plataforma); null si no hay ninguna. */
async function apolloFor(ctx: Ctx, userId: string): Promise<apolloAuth.ApolloAuth | null> {
  if (ctx.apolloByUser.has(userId)) return ctx.apolloByUser.get(userId) ?? null;
  let auth: apolloAuth.ApolloAuth | null = null;
  try { auth = await apolloAuth.resolveApolloAuth(ctx.db, userId); } catch (e) { console.warn("[campaign-run] apollo auth", userId, apolloAuth.humanError(e)); }
  ctx.apolloByUser.set(userId, auth);
  return auth;
}

/** Access token de Gmail del usuario (una vez por run); null si no conectó Gmail o el refresh falla. */
async function gmailFor(ctx: Ctx, userId: string): Promise<{ token: string; email: string } | null> {
  if (ctx.gmailByUser.has(userId)) return ctx.gmailByUser.get(userId) ?? null;
  let out: { token: string; email: string } | null = null;
  if (gmail.googleCredentials()) {
    const { data: acct } = await ctx.db.from("gmail_accounts").select("email, refresh_token, status").eq("user_id", userId).maybeSingle();
    if (acct?.refresh_token && acct.status === "connected") {
      const token = await gmail.refreshAccessToken(acct.refresh_token);
      if (token) out = { token, email: String(acct.email) };
      else console.warn("[campaign-run] gmail refresh failed for", userId);
    }
  }
  ctx.gmailByUser.set(userId, out);
  return out;
}

/** Última respuesta del lead en el hilo de Gmail posterior a nuestro envío (Apollo nunca entrega el texto). */
async function gmailReply(ctx: Ctx, userId: string, threadId: string | null, contactEmail: string | null, sentAt: string | null): Promise<{ body: string; subject: string; at: string | null } | null> {
  // Sin hilo (Apollo no lo entrega para un email individual) se busca por
  // remitente: lo que el lead escribió al buzón conectado desde el envío.
  if (!threadId && !contactEmail) return null;
  const g = await gmailFor(ctx, userId);
  if (!g) return null;
  try {
    const sentMs = sentAt ? (Date.parse(sentAt) || 0) : 0;
    const since = sentMs ? Math.floor(sentMs / 1000) - 60 : undefined;
    const msgs = threadId
      ? await gmail.readThread(g.token, g.email, { threadId, contactEmail: contactEmail ?? undefined, since })
      : await gmail.findInbound(g.token, g.email, { contactEmail: contactEmail!, since });
    const inbound = msgs.filter((m) => !m.outbound && (m.internal_date ?? 0) >= sentMs - 60_000);
    const last = inbound[inbound.length - 1];
    if (!last) return null;
    return {
      body: (last.body || last.snippet || "").slice(0, 8000),
      subject: last.subject,
      at: last.internal_date ? new Date(last.internal_date).toISOString() : null,
    };
  } catch (e) {
    console.warn("[campaign-run] gmail thread", threadId, (e as Error)?.message ?? e);
    return null;
  }
}

/** Preferencia del canal Email (Apollo o buzones propios), una vez por run. */
async function emailSettingsFor(ctx: Ctx, userId: string): Promise<EmailSettings> {
  if (!ctx.emailSettingsByUser.has(userId)) ctx.emailSettingsByUser.set(userId, await loadEmailSettings(ctx.db, userId));
  return ctx.emailSettingsByUser.get(userId)!;
}

/**
 * Cuenta de WhatsApp con la que sale el envío: Meta directo si está
 * conectada, si no WATI (_shared/whatsapp.ts#pickWhatsAppAccount).
 */
async function whatsappAccount(ctx: Ctx, userId: string): Promise<Json | null> {
  if (ctx.watiByUser.has(userId)) return ctx.watiByUser.get(userId) ?? null;
  const acc = await whatsapp.loadWhatsAppAccount(ctx.db, userId);
  ctx.watiByUser.set(userId, acc);
  return acc;
}

async function dripifyAccount(ctx: Ctx, userId: string): Promise<Json | null> {
  if (ctx.dripifyByUser.has(userId)) return ctx.dripifyByUser.get(userId) ?? null;
  const { data } = await ctx.db.from("channel_accounts").select("*").eq("user_id", userId).eq("provider", "dripify").maybeSingle();
  ctx.dripifyByUser.set(userId, data ?? null);
  return data ?? null;
}

/** Cuentas de LinkedIn propias del usuario (puede haber varias), la principal primero. */
async function unipileAccounts(ctx: Ctx, userId: string): Promise<Json[]> {
  if (ctx.unipileByUser.has(userId)) return ctx.unipileByUser.get(userId) ?? [];
  const rows = await liAccounts.loadAccounts(ctx.db, userId);
  ctx.unipileByUser.set(userId, rows);
  return rows;
}

/**
 * Cuenta de LinkedIn con la que sale este lead (linkedin-accounts.ts
 * `pickSender`): la que ya lo contactó; en su primer contacto, una de las
 * elegidas en la campaña (`sender.linkedin_account_ids`), repartidas al azar
 * en partes iguales (prueba A/B) — sin elegir, la principal.
 */
async function linkedinSender(ctx: Ctx, en: Json, campaign: Json): Promise<{ acc: Json; rows: Json[]; reassigned: boolean }> {
  const rows = await unipileAccounts(ctx, en.user_id);
  const refs = en.provider_refs ?? {};
  const pick = liAccounts.pickSender(rows, {
    pinnedId: refs.unipile_account_id,
    touched: !!refs.unipile_provider_id,
    campaignIds: campaign?.sender?.linkedin_account_ids,
    key: String(en.id),
  });
  if (!pick.account) {
    throw new StepError(pick.reason === "campaign_accounts_missing"
      ? "Las cuentas de LinkedIn elegidas en esta campaña ya no están conectadas: elige otra en la campaña o vuelve a conectarlas en Canales → LinkedIn."
      : "Tu cuenta de LinkedIn no está conectada: conéctala en Canales → LinkedIn.", "hold");
  }
  return { acc: pick.account, rows, reassigned: pick.reassigned };
}

/** Envíos nativos de LinkedIn de UNA cuenta en 24 h / 7 días y el último (para el ritmo). */
async function linkedinCounts(ctx: Ctx, acc: Json, rows: Json[]): Promise<liLimits.SendCounts> {
  const key = String(acc.id);
  if (ctx.liCounts.has(key)) return ctx.liCounts.get(key)!;
  const c: liLimits.SendCounts = await liAccounts.sendCounts(ctx.db, acc.user_id, acc, rows, ctx.now);
  ctx.liCounts.set(key, c);
  return c;
}

/**
 * Error de Unipile en un envío → qué hacer. Un problema de la CUENTA
 * (desconectada, checkpoint, restringida) o un límite de LinkedIn retiene
 * todos los envíos de LinkedIn de ese usuario (config.send_block); uno del
 * lead falla solo ese paso y la cadencia sigue.
 */
async function unipileStepError(ctx: Ctx, acc: Json, e: unknown): Promise<StepError> {
  const cls = unipile.classifyError(e);
  const msg = unipile.humanError(e);
  if (cls === "session") return await unipileSessionError(ctx, acc, e, msg);
  if (cls === "account" || cls === "limit" || cls === "throttle") {
    const at = ctx.now.toISOString();
    const ue = e as unipile.UnipileError;
    // El código y el detalle que devolvió LinkedIn/Unipile quedan a la vista
    // en Canales → LinkedIn (antes había que ir a la base para saberlo).
    const block: Json = { reason: msg, code: ue?.type || cls, status: ue?.status ?? null, detail: String(ue?.message ?? "").slice(0, 240), at };
    const set: Json = { send_block: block };
    if (cls === "limit") {
      block.until = new Date(ctx.now.getTime() + liLimits.LINKEDIN_LIMITS.limit_block_ms).toISOString();
      set.last_limited_at = at;
    } else if (cls === "throttle") {
      // Ritmo de la API de Unipile: pausa corta, sin last_limited_at (no baja los topes).
      block.until = new Date(ctx.now.getTime() + liLimits.LINKEDIN_LIMITS.throttle_block_ms).toISOString();
    }
    const config = await patchChannelConfig(ctx.db, acc.id, set);
    acc.config = config ?? { ...(acc.config ?? {}), ...set };
    if (cls === "account") await ctx.db.from("channel_accounts").update({ status: "error", last_error: msg }).eq("id", acc.id);
    return new StepError(msg, "hold");
  }
  if (cls === "recipient") return new StepError(msg, "fail");
  return new StepError(msg, "hold_short");
}

/**
 * `no_client_session`: la sesión de la cuenta en Unipile está detenida. Antes
 * se trataba como error pasajero y CADA lead lo reintentaba por su cuenta cada
 * hora con el texto crudo de Unipile. Ahora es de la cuenta: se reinicia una
 * vez y se retienen todos los envíos de LinkedIn SESSION_RETRY_MS; si al
 * reintentar vuelve a fallar igual (dentro de SESSION_ESCALATE_MS), se pide
 * reconectar (bloqueo sin fecha, como una cuenta desconectada).
 */
const SESSION_RETRY_MS = 20 * 60 * 1000;
const SESSION_ESCALATE_MS = 3 * 60 * 60 * 1000;
async function unipileSessionError(ctx: Ctx, acc: Json, e: unknown, msg: string): Promise<StepError> {
  const ue = e as unipile.UnipileError;
  const at = ctx.now.toISOString();
  const prev = acc.config?.session_restart;
  const recent = prev?.at && ctx.now.getTime() - Date.parse(prev.at) < SESSION_ESCALATE_MS;
  const detail = String(ue?.message ?? "").slice(0, 240);
  if (recent && Number(prev.count ?? 1) >= 2) {
    const reason = "La sesión de tu cuenta de LinkedIn sigue detenida después de reiniciarla: vuelve a conectar tu cuenta en Canales → LinkedIn.";
    const block: Json = { reason, code: ue?.type || "no_client_session", status: ue?.status ?? null, detail, at };
    const config = await patchChannelConfig(ctx.db, acc.id, { send_block: block });
    acc.config = config ?? { ...(acc.config ?? {}), send_block: block };
    await ctx.db.from("channel_accounts").update({ status: "error", last_error: reason }).eq("id", acc.id);
    return new StepError(reason, "hold");
  }
  const env = unipile.unipileEnv();
  let restarted = false;
  if (env) {
    try { await unipile.restartAccount(env, acc.secret); restarted = true; } catch (re) { console.warn("[campaign-run] unipile restart", acc.user_id, unipile.humanError(re)); }
  }
  const until = new Date(ctx.now.getTime() + SESSION_RETRY_MS);
  const block: Json = { reason: msg, code: ue?.type || "no_client_session", status: ue?.status ?? null, detail, at, until: until.toISOString() };
  const restart: Json = { at: recent ? prev.at : at, count: (recent ? Number(prev.count ?? 1) : 0) + 1, ok: restarted };
  const config = await patchChannelConfig(ctx.db, acc.id, { send_block: block, session_restart: restart });
  acc.config = config ?? { ...(acc.config ?? {}), send_block: block, session_restart: restart };
  return new StepError(msg, "defer", until);
}

/** Texto de un paso de LinkedIn nativo: propio (con variables) o el mensaje IA aprobado. */
async function linkedinText(ctx: Ctx, en: Json, step: StepLike, member: Json, sender: Json): Promise<{ body: string; messageId: string | null }> {
  if (step.content_kind === "custom") {
    return { body: fill(step.body ?? "", member, sender, await withAgenda(ctx, en, member, step.body ?? "")), messageId: null };
  }
  const t = await aiText(ctx, en, step);
  const agenda = await withAgenda(ctx, en, member, t.body);
  return { body: t.body.replace(new RegExp(AGENDA_RE.source, "gi"), agenda), messageId: t.messageId };
}

/**
 * Mensaje de LinkedIn (cuenta propia) a un lead que todavía no aceptó: si esta
 * cadencia le mandó la invitación, el paso espera a que acepte (la aceptación
 * lo despierta al momento: `unipile-webhook` y la sincronización de
 * relaciones adelantan `next_run_at`), hasta LINKEDIN_ACCEPT_WAIT_DAYS desde
 * la invitación; vencido el plazo, o sin invitación de esta cadencia, se
 * omite y la cadencia sigue. Nunca vuelve si no hay que esperar ni omitir.
 */
async function waitForAcceptance(ctx: Ctx, en: Json): Promise<never> {
  const { data: inv } = await ctx.db.from("campaign_events").select("created_at")
    .eq("enrollment_id", en.id).eq("channel", "linkedin").eq("type", "connection_sent")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!inv?.created_at) {
    throw new StepError("El lead no es tu contacto en LinkedIn y esta cadencia no le envió invitación: se omite el mensaje y sigue con el siguiente paso.", "skip");
  }
  const deadline = Date.parse(inv.created_at) + flowLib.LINKEDIN_ACCEPT_WAIT_DAYS * 24 * 60 * 60 * 1000;
  if (ctx.now.getTime() >= deadline) {
    throw new StepError(`No aceptó la conexión de LinkedIn en ${flowLib.LINKEDIN_ACCEPT_WAIT_DAYS} días: se omite el mensaje y sigue con el siguiente paso.`, "skip");
  }
  const retry = Math.min(ctx.now.getTime() + 60 * 60 * 1000, deadline);
  throw new StepError(liLimits.ACCEPT_WAIT_DETAIL, "defer", new Date(retry));
}

async function campaignById(ctx: Ctx, id: string): Promise<Json | null> {
  if (ctx.campaignCache.has(id)) return ctx.campaignCache.get(id) ?? null;
  const { data } = await ctx.db.from("campaigns").select("*").eq("id", id).maybeSingle();
  ctx.campaignCache.set(id, data ?? null);
  return data ?? null;
}

async function sentLast24h(ctx: Ctx, userId: string, channel: string): Promise<number> {
  const k = `${userId}:${channel}`;
  if (ctx.sentToday.has(k)) return ctx.sentToday.get(k)!;
  const since = new Date(ctx.now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const { count } = await ctx.db
    .from("campaign_events")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("channel", channel)
    .in("type", channel === "linkedin" ? ["sent", "queued"] : ["sent"])
    .gte("created_at", since);
  // Un envío que el proveedor después no pudo entregar (recibo `failed` con el
  // id del mensaje, de wati-webhook) no cuenta para el tope: 50 saludos que
  // Meta rechazó dejaban a los otros 50 leads esperando al día siguiente.
  const { count: undelivered } = await ctx.db
    .from("campaign_events")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("channel", channel)
    .eq("type", "failed")
    .not("provider_message_id", "is", null)
    .gte("created_at", since);
  const used = Math.max(0, (count ?? 0) - (undelivered ?? 0));
  ctx.sentToday.set(k, used);
  return used;
}

async function event(ctx: Ctx, en: Json, channel: string, type: string, extra: Json = {}) {
  const { error } = await ctx.db.from("campaign_events").insert({
    enrollment_id: en.id,
    campaign_id: en.campaign_id,
    member_id: en.member_id,
    user_id: en.user_id,
    channel,
    type,
    step_position: extra.step_position ?? en.next_position,
    node_id: extra.node_id === undefined ? (en.next_node_id ?? null) : extra.node_id,
    provider_message_id: extra.provider_message_id ?? null,
    detail: extra.detail ? String(extra.detail).slice(0, 400) : null,
    payload: extra.payload ?? {},
  });
  if (error) console.error("[campaign-run] event insert:", error.message);
}

async function finish(ctx: Ctx, en: Json, patch: Json) {
  // Solo si la fila sigue reclamada por esta corrida. Si un webhook la pasó a
  // `replied` (o el usuario la pausó) mientras se procesaba, ese estado
  // manda: pisarlo con `active` volvía a escribirle a un lead que ya
  // respondió, la única regla que el motor promete no romper.
  const { data, error } = await ctx.db.from("campaign_enrollments")
    .update({ processing_since: null, ...patch })
    .eq("id", en.id)
    .eq("status", "processing")
    .select("id");
  if (error) { console.error("[campaign-run] enrollment update:", error.message); return; }
  if (!data || !data.length) {
    await ctx.db.from("campaign_enrollments").update({ processing_since: null }).eq("id", en.id);
  }
}

async function spendCredits(ctx: Ctx, en: Json) {
  const userId = en.user_id as string;
  const { count, error: countErr } = await ctx.db
    .from("credit_transactions")
    .select("id", { count: "exact", head: true })
    .eq("reason", "campaign_lead")
    .eq("section_key", String(en.id));
  if (countErr) console.warn("[campaign-run] campaign_lead lookup:", countErr.message);
  if ((count ?? 0) > 0) return; // este lead ya pagó su entrada a la campaña
  const { data, error } = await ctx.db.rpc("spend_credits", { p_user_id: userId, p_amount: CAMPAIGN_LEAD_COST });
  if (error || data === null || data === undefined) {
    console.warn("[campaign-run] spend_credits:", error?.message ?? "sin saldo");
    return;
  }
  await ctx.db.from("credit_transactions").insert({ user_id: userId, delta: -CAMPAIGN_LEAD_COST, reason: "campaign_lead", section_key: String(en.id) });
}

/** 1 crédito por envío de LinkedIn desde la cuenta propia (una vez por paso y lead). */
async function spendLinkedinSend(ctx: Ctx, en: Json, nodeId: string | null) {
  const key = `${en.id}:${nodeId ?? "?"}`;
  const { count } = await ctx.db.from("credit_transactions").select("id", { count: "exact", head: true })
    .eq("reason", "linkedin_send").eq("section_key", key);
  if ((count ?? 0) > 0) return;
  const { data, error } = await ctx.db.rpc("spend_credits", { p_user_id: en.user_id, p_amount: LINKEDIN_SEND_COST });
  if (error || data === null || data === undefined) {
    console.warn("[campaign-run] spend_credits linkedin_send:", error?.message ?? "sin saldo");
    return;
  }
  await ctx.db.from("credit_transactions").insert({ user_id: en.user_id, delta: -LINKEDIN_SEND_COST, reason: "linkedin_send", section_key: key });
}

function channelKey(stepChannel: string): string {
  if (stepChannel === "call") return "phone";
  return stepChannel.startsWith("linkedin") ? "linkedin" : stepChannel;
}

// skip       → el paso se omite (evento skipped) y el lead sigue con el siguiente.
// fail       → el proveedor rechazó ESTE envío (evento failed); el lead sigue igual.
// hold       → algo que el usuario debe arreglar (canal sin conectar, plantilla
//              sin aprobar): se reintenta en 6 h sin avanzar.
// hold_short → como hold pero en 1 h (campaña de LinkedIn pendiente de vincular).
// stop       → el enrolamiento pasa a error (el lead ya no existe, fallo estructural).
// wait / wait_short → espera un mensaje IA (aprobación o generación en curso).
// pace       → ritmo de LinkedIn nativo (tope o espacio entre envíos): se
//              reintenta a la hora exacta `retryAt`, sin evento.
// defer      → reintentar a una hora precisa (`retryAt`) sin avanzar: buzones
//              propios en su tope diario, en su separación o fuera de horario.
// wait_call  → la tarea de llamar espera al SDR (sin evento ni error_detail:
//              no es algo que haya que "reintentar"); vuelve a mirar en `retryAt`.
type StepErrorMode = "skip" | "fail" | "hold" | "hold_short" | "stop" | "wait" | "wait_short" | "pace" | "defer" | "wait_call";
class StepError extends Error {
  mode: StepErrorMode;
  retryAt: Date | null;
  constructor(message: string, mode: StepErrorMode, retryAt: Date | null = null) {
    super(message);
    this.mode = mode;
    this.retryAt = retryAt;
  }
}

/**
 * Error de envío de WhatsApp → modo del paso. Credencial vencida = retener.
 * Meta contesta algunas fallas en el mismo envío (WATI las avisa después por
 * webhook): una de la CUENTA (#131037…) o de la PLANTILLA (#132001…) retiene
 * el paso con el motivo, igual que el recibo de falla, en vez de quemarle el
 * envío al lead. El resto = fallar este paso y seguir con el siguiente canal.
 */
function sendError(e: unknown, acc: Json, what: string, templateName: string | null): StepError {
  const msg = `${whatsapp.providerLabel(acc)} no aceptó ${what}: ${whatsapp.humanError(e)}`;
  if (whatsapp.isAuthError(e)) return new StepError(msg, "hold");
  const block = whatsapp.sendBlockCode(e);
  if (block) return new StepError(wati.accountBlockMessage(block), "hold");
  if (e instanceof meta.MetaError) {
    const fault = wati.templateFaultCode(e.message);
    if (fault && templateName) return new StepError(wati.templateFaultMessage(templateName, fault), "hold");
  }
  return new StepError(msg, "fail");
}

/**
 * Meta contesta el bloqueo de la CUENTA (131037) en el mismo envío: se sella
 * `config.send_block` como hacía el webhook de WATI. Sin esto cada lead
 * probaba por su cuenta cada 6 h, el botón «Meta ya lo aprobó» no tenía qué
 * soltar y la aprobación del nombre nunca volvía a registrar el número.
 */
async function sealSendBlock(ctx: Ctx, acc: Json, err: unknown) {
  const code = whatsapp.sendBlockCode(err);
  if (!code) return;
  const send_block = { code, detail: whatsapp.humanError(err).slice(0, 300), at: ctx.now.toISOString() };
  acc.config = (await patchChannelConfig(ctx.db, acc.id, { send_block })) ?? { ...(acc.config ?? {}), send_block };
  // Si Meta ya dice que el nombre está aprobado, se vuelve a registrar el
  // número y se suelta para probar otro envío en la corrida siguiente.
  if (acc.provider === "meta") {
    try { await whatsapp.syncMetaAccount(ctx.db, acc, { phone: true }); }
    catch (e) { console.error("[campaign-run] meta sync tras 131037:", (e as Error)?.message ?? e); }
  }
  // La prueba con el número recién registrado sale en la corrida siguiente.
  ctx.watiProbed.add(acc.user_id);
}

async function completeEnrollment(ctx: Ctx, en: Json, detail: string) {
  await event(ctx, en, "system", "completed", { detail });
  await finish(ctx, en, { status: "completed", next_run_at: null, stop_reason: "Cadencia completada." });
}

// ── Contenido IA por paso (campaign_messages) ───────────────────────────────

interface AiText { subject: string; body: string; messageId: string | null }

/**
 * Texto IA de un paso. Sale SIEMPRE de campaign_messages (una fila por lead y
 * por paso de ESTA campaña): el mensaje pertenece a la campaña, no al lead.
 * Sin fila todavía, lo escribe el pase "preparar" de esta misma corrida y el
 * paso se reintenta en 2 min. Antes la apertura reutilizaba el outreach de 5
 * capas guardado en la lista; eso se quitó el 2026-09-15 porque hacía que el
 * primer mensaje de toda campaña fuera el mismo texto de la lista, ignorando
 * el ángulo y las instrucciones del paso.
 */
async function aiText(ctx: Ctx, en: Json, step: StepLike): Promise<AiText> {
  if (!step.node_id) throw new StepError("El paso no tiene id de nodo: edita la cadencia de la campaña.", "skip");
  const { data: row } = await ctx.db
    .from("campaign_messages")
    .select("id, status, subject, body, error_detail")
    .eq("enrollment_id", en.id)
    .eq("node_id", step.node_id)
    .maybeSingle();
  if (row) {
    if (row.status === "approved") return { subject: String(row.subject ?? ""), body: String(row.body ?? ""), messageId: row.id };
    if (row.status === "draft") throw new StepError("El mensaje IA de este paso espera tu aprobación en la campaña.", "wait");
    if (row.status === "error") throw new StepError("No se pudo generar el mensaje IA: " + (row.error_detail || "sin detalle"), "skip");
    if (row.status === "sent") throw new StepError("El mensaje de este paso ya se envió.", "skip");
    throw new StepError("El mensaje de este paso quedó omitido.", "skip");
  }
  if (!["email", "whatsapp", "call"].includes(step.channel) && !flowLib.isNativeLinkedin(step)) throw new StepError("No hay mensaje IA para este canal.", "skip");
  // Lo genera el pase "preparar" de esta misma corrida; se reintenta en 2 min.
  throw new StepError("Generando el mensaje IA de este paso…", "wait_short");
}

// ── Campaña de LinkedIn del paso ────────────────────────────────────────────
// Dripify no permite crear campañas por API: la campaña diseñada en
// Predictable (linkedin_campaigns) se vincula a la que el usuario crea en
// Dripify con el MISMO nombre. Si el paso apunta a una todavía sin vincular,
// se relee la lista de campañas de Dripify (una vez por usuario y corrida) y
// se vincula sola.

function sameName(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  return !!norm(a) && norm(a) === norm(b);
}

async function dripifyCampaignsFor(ctx: Ctx, userId: string, acc: Json): Promise<dripify.DripifyCampaign[] | null> {
  if (ctx.dripifyCampaignsByUser.has(userId)) return ctx.dripifyCampaignsByUser.get(userId) ?? null;
  let list: dripify.DripifyCampaign[] | null = null;
  try {
    list = await dripify.listCampaigns(acc.secret);
    await ctx.db.from("channel_accounts").update({ config: { ...(acc.config ?? {}), campaigns: list, campaigns_synced_at: ctx.now.toISOString() } }).eq("id", acc.id);
    acc.config = { ...(acc.config ?? {}), campaigns: list };
  } catch (e) {
    console.warn("[campaign-run] dripify campaigns", userId, dripify.humanError(e));
  }
  ctx.dripifyCampaignsByUser.set(userId, list);
  return list;
}

async function resolveLinkedinCampaign(ctx: Ctx, userId: string, acc: Json, step: StepLike): Promise<{ id: number; name: string | null }> {
  const direct = Number(step.settings?.dripify_campaign_id);
  if (direct) return { id: direct, name: step.settings?.dripify_campaign_name ?? null };
  const ownId = String(step.settings?.linkedin_campaign_id ?? "");
  if (!ownId) throw new StepError("El paso de LinkedIn no tiene campaña elegida. Edita la campaña.", "hold");
  const { data: lc } = await ctx.db.from("linkedin_campaigns").select("id, name, status, purpose, dripify_campaign_id, dripify_campaign_name").eq("id", ownId).eq("user_id", userId).maybeSingle();
  if (!lc) throw new StepError("La campaña de LinkedIn diseñada en Predictable ya no existe. Edita el paso.", "hold");
  // Conexión y mensaje son campañas distintas en Dripify a propósito: si el
  // paso apunta a la del otro tipo, el lead entraría a la secuencia
  // equivocada (y Dripify la seguiría solo aunque responda por otro canal).
  const want = step.channel === "linkedin_message" ? "message" : "connect";
  const has = String(lc.purpose ?? "connect");
  if (has !== want) {
    const label = want === "message" ? "de solo mensaje" : "de solo conexión";
    throw new StepError(`El paso necesita una campaña de LinkedIn ${label} y «${lc.name}» es ${has === "message" ? "de mensaje" : "de conexión"}. Edita el paso.`, "hold");
  }
  if (lc.dripify_campaign_id) return { id: Number(lc.dripify_campaign_id), name: lc.dripify_campaign_name ?? lc.name };
  const list = await dripifyCampaignsFor(ctx, userId, acc);
  const found = (list ?? []).find((c) => sameName(c.name, lc.name));
  if (!found) {
    throw new StepError(`La campaña de LinkedIn «${lc.name}» todavía no existe en Dripify: créala allá con ese mismo nombre (Campañas → LinkedIn → ver pasos) y se vincula sola.`, "hold_short");
  }
  await ctx.db.from("linkedin_campaigns").update({ dripify_campaign_id: found.id, dripify_campaign_name: found.name, status: "linked", linked_at: ctx.now.toISOString(), updated_at: ctx.now.toISOString() }).eq("id", lc.id);
  return { id: found.id, name: found.name };
}

// ── Ejecución de un paso (compartida por grafo y camino legado) ─────────────

async function executeStep(ctx: Ctx, en: Json, campaign: Json, member: Json, step: StepLike) {
  const db = ctx.db;
  const sender = campaign.sender ?? {};

  if (step.channel === "whatsapp") {
    const acc = await whatsappAccount(ctx, en.user_id);
    if (!acc) throw new StepError("WhatsApp no está conectado.", "hold");
    const phone = wati.digits(member.phone);
    if (!phone) throw new StepError("El lead no tiene teléfono revelado: se omite el WhatsApp y sigue con el siguiente paso.", "skip");
    // ¿Está en WhatsApp? (_shared/phone-lines.ts). Un fijo o el conmutador de
    // la empresa no recibe la plantilla, y un número que ya respondió #131026
    // no se vuelve a intentar en ninguna campaña: el paso se omite con su
    // motivo y el lead sigue con el siguiente canal. Ante la duda se envía.
    const reach = await waReach.reachForMember(db, en.user_id, member);
    if (!reach.send) throw new StepError(phoneLines.skipMessage(reach), "skip");
    // Meta está rechazando todo envío de la cuenta (nombre visible sin
    // aprobar, lo sella wati-webhook): se retiene sin gastar un envío que va a
    // fallar. Vencido el plazo, UN solo lead por corrida prueba de nuevo; si
    // entrega, el webhook levanta el bloqueo y el resto sale en las corridas
    // siguientes; si vuelve a fallar, el bloqueo se renueva.
    const block = wati.activeAccountBlock(acc.config, ctx.now);
    if (block) throw new StepError(wati.accountBlockMessage(block.code), "hold");
    if (acc.config?.send_block?.code) {
      if (ctx.watiProbed.has(en.user_id)) {
        // Soltado porque Meta ya aprobó el nombre: el lead no espera 1 h por
        // gusto; el recibo de entrega de la prueba lo adelanta a ahora.
        const msg = acc.config.send_block.released ? wati.ACCOUNT_BLOCK_PROBING_MESSAGE : wati.accountBlockMessage(String(acc.config.send_block.code));
        throw new StepError(msg, "hold_short");
      }
      ctx.watiProbed.add(en.user_id);
    }
    // Número de Meta con la calidad en rojo (o restringido): se retiene la
    // campaña antes de que Meta lo bloquee (_shared/meta-whatsapp.ts,
    // qualityGuardActive). El usuario puede apagar la protección.
    if (acc.provider === "meta" && meta.qualityGuardActive(acc.config)) throw new StepError(meta.QUALITY_HOLD_MESSAGE, "hold");
    const wa = whatsapp.sender(acc);
    const localId = crypto.randomUUID();
    let sentId: string = localId;
    let sentWamid: string | null = null;
    let bodyText = "";
    let messageId: string | null = null;
    let templateName: string | null = null;

    if (step.content_kind === "template") {
      // Cada paso de WhatsApp lleva la plantilla que el usuario eligió para
      // ESE paso (settings.template_name, del catálogo config.templates.all).
      // No hay plantillas predeterminadas (2026-10-02). Un paso guardado con
      // las ranuras viejas "Saludo 1 / Recordatorio / Último intento" trae
      // settings.template_slot y se resuelve con config.templates.items hasta
      // que el usuario elija una (la migración 20261002000001 ya las convierte).
      const wanted = typeof step.settings?.template_name === "string" ? step.settings.template_name.trim() : "";
      const slot = String(step.settings?.template_slot ?? "");
      const slotItem = !wanted && /^[abc]$/.test(slot) ? acc.config?.templates?.items?.[slot] : null;
      const name = wanted || String(slotItem?.name ?? "").trim();
      if (!name) {
        throw new StepError("Este paso de WhatsApp no tiene una plantilla elegida: edita la campaña y elige una. Se omite el WhatsApp.", "skip");
      }
      const tpl = (acc.config?.templates?.all ?? []).find((t: Json) => t?.name === name) ?? (slotItem?.name ? slotItem : null);
      if (!tpl?.name) throw new StepError(`La plantilla "${name}" no existe en tu cuenta de WhatsApp. Actualiza las plantillas en Campañas → WhatsApp.`, "hold");
      const tplStatus = String(tpl.status ?? "PENDING");
      // Borrada / rechazada / pausada / deshabilitada: Meta no la va a aprobar
      // sola, así que el paso se omite y el lead sigue con los otros canales
      // (en vez de quedarse esperando 6 h tras 6 h y bloquear el email que
      // viene después). En revisión (PENDING): se espera, la aprobación suele
      // llegar en horas.
      if (wati.isTemplateDead(tplStatus)) {
        const why = /delet/i.test(tplStatus)
          ? "ya no existe en tu cuenta de WhatsApp"
          : /reject/i.test(tplStatus)
            ? "fue rechazada por Meta"
            : `quedó ${tplStatus} en Meta`;
        throw new StepError(`La plantilla "${tpl.name}" ${why}: se omite el WhatsApp. Edita la campaña y elige otra plantilla aprobada para este paso.`, "skip");
      }
      if (!wati.isTemplateApproved(tplStatus)) {
        throw new StepError(`La plantilla "${tpl.name}" aún no está aprobada por Meta (${tplStatus}).`, "hold");
      }
      if (acc.provider === "meta") {
        const problem = whatsapp.metaTemplateProblem(tpl);
        if (problem) throw new StepError(problem + " Se omite el WhatsApp.", "skip");
      }
      // Meta rechazó esta plantilla en un envío reciente (#132001…) aunque el
      // catálogo diga APPROVED (_shared/wati-receipts.ts la marca): no se
      // quema otro saludo. El lead espera con el motivo hasta que el usuario
      // elija otra plantilla para el paso. Vencida la marca, UN lead por
      // corrida la prueba: si se entrega, la marca se levanta.
      const fault = wati.activeTemplateFault(acc.config, String(tpl.name), ctx.now);
      if (fault) throw new StepError(wati.templateFaultMessage(String(tpl.name), fault.code), "hold");
      if (acc.config?.template_faults?.[tpl.name]?.code) {
        const key = `${en.user_id}:${tpl.name}`;
        if (ctx.templateProbed.has(key)) throw new StepError(wati.templateFaultMessage(String(tpl.name), String(acc.config.template_faults[tpl.name].code)), "hold_short");
        ctx.templateProbed.add(key);
      }
      // Cada variable se llena con el dato del lead; si falta alguna, el paso
      // se omite en vez de mandar un mensaje con un hueco.
      const params: Record<string, string> = {};
      const tplAgenda = wati.templateVariables(tpl.body).some((v) => /^(link_agenda|agenda)$/i.test(v))
        ? await withAgenda(ctx, en, member, "{{link_agenda}}") : "";
      for (const v of wati.templateVariables(tpl.body)) {
        const k = v.toLowerCase();
        params[v] = /^(link_agenda|agenda)$/.test(k) ? tplAgenda
          : /^(name|nombre|first_name|1)$/.test(k) ? firstName(member)
          : /^(full_name|nombre_completo|fullname)$/.test(k) ? String(member.name ?? "").trim()
          : /^(company|empresa|compania)$/.test(k) ? String(member.company ?? "").trim()
          : /^(title|cargo|puesto|rol)$/.test(k) ? String(member.title ?? "").trim()
          : "";
      }
      const missing = Object.keys(params).filter((k) => !params[k]);
      if (missing.length) throw new StepError(`La plantilla "${tpl.name}" necesita ${missing.map((k) => `{{${k}}}`).join(", ")} y el lead no lo tiene: se omite el WhatsApp.`, "skip");
      bodyText = String(tpl.body ?? "");
      for (const [k, v] of Object.entries(params)) bodyText = bodyText.replace(new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, "gi"), v);
      try {
        const r = await wa.sendTemplate({
          template: tpl,
          broadcastName: `px_${String(campaign.name).slice(0, 40)}_${localId.slice(0, 8)}`,
          phone,
          localId,
          params,
        });
        sentId = r.messageId;
        sentWamid = r.wamid;
      } catch (e) {
        // Igual que el texto libre: un 429/5xx o un corte de red era un error
        // genérico → modo "stop" y el enrolamiento quedaba en `error` para
        // siempre. 401 = retener (credencial); el resto = fallar este paso y
        // seguir con el siguiente canal.
        // Una falla que dice «no está en WhatsApp» (#131026) marca el número
        // para no volver a gastar plantillas en él (_shared/wa-reachability.ts).
        // El adaptador lanza también cuando WATI responde accepted:false.
        await waReach.learnFromFailure(db, en.user_id, phone, (e as Error)?.message, "send", member.id);
        await sealSendBlock(ctx, acc, e);
        throw sendError(e, acc, "la plantilla", String(tpl.name));
      }
      templateName = String(tpl.name);
    } else {
      // Texto libre: solo dentro de la ventana de 24 h desde el último
      // mensaje del lead; si no hay sesión, WhatsApp lo rechazaría.
      const last = en.last_inbound_whatsapp_at ? new Date(en.last_inbound_whatsapp_at).getTime() : 0;
      if (!last || ctx.now.getTime() - last > WHATSAPP_SESSION_MS) {
        throw new StepError("Sin sesión de WhatsApp abierta (el lead no escribió en las últimas 24 h).", "skip");
      }
      if (step.content_kind === "custom") {
        bodyText = fill(step.body ?? "", member, sender, await withAgenda(ctx, en, member, step.body ?? ""));
      } else {
        const t = await aiText(ctx, en, step);
        bodyText = t.body.replace(new RegExp(AGENDA_RE.source, "gi"), await withAgenda(ctx, en, member, t.body));
        messageId = t.messageId;
      }
      if (!bodyText.trim()) throw new StepError("No hay mensaje personalizado generado para este lead.", "skip");
      try {
        const r = await wa.sendText(phone, bodyText);
        // WATI: la fila se sigue guardando con nuestro id (como siempre); Meta
        // devuelve el WAMID al instante y es lo que traen sus recibos.
        if (acc.provider === "meta") { sentId = r.messageId; sentWamid = r.wamid; }
      } catch (e) { await sealSendBlock(ctx, acc, e); throw sendError(e, acc, "el mensaje", null); }
    }

    await db.from("inbox_messages").insert({
      user_id: en.user_id, member_id: member.id, channel: "whatsapp", provider: acc.provider, direction: "out",
      contact_ref: phone, body: bodyText, provider_message_id: sentId, status: "pending", sent_at: ctx.now.toISOString(),
      campaign_id: campaign.id, enrollment_id: en.id,
      payload: { campaign_id: campaign.id, step_position: step.position, node_id: step.node_id, content_kind: step.content_kind, template_name: templateName, ...(sentWamid ? { wamid: sentWamid } : {}) },
    });
    // Un 200 es "aceptado", no "entregado": el estado real llega por el
    // webhook (wati-webhook / meta-whatsapp-webhook) o, si WATI no avisa, lo
    // trae reconcileWatiReceipts.
    await event(ctx, en, "whatsapp", "sent", { provider_message_id: sentId, detail: bodyText.slice(0, 200), step_position: step.position, node_id: step.node_id, payload: { ...(templateName ? { template_name: templateName } : {}), ...(sentWamid ? { wamid: sentWamid, provider: acc.provider } : {}) } });
    if (messageId) await db.from("campaign_messages").update({ status: "sent", sent_at: ctx.now.toISOString() }).eq("id", messageId);
    ctx.sentToday.set(`${en.user_id}:whatsapp`, (await sentLast24h(ctx, en.user_id, "whatsapp")) + 1);
    if (["no_contactado", "en_campana"].includes(member.contact_status)) {
      await db.from("prospect_list_members").update({ contact_status: "saludo_enviado", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
    }
    await spendCredits(ctx, en);
  } else if (step.channel === "email") {
    // Sin email revelado el paso se omite ANTES de pedir el texto IA: para
    // esos leads preparePending nunca crea la fila de campaign_messages, así
    // que aiText() lanzaba wait_short cada 2 min para siempre y el lead
    // jamás llegaba al paso siguiente (LinkedIn / WhatsApp).
    if (!hasEmail(member)) throw new StepError("El lead no tiene email revelado: se omite el email y sigue con el siguiente paso.", "skip");
    let subject = "", bodyText = "";
    let messageRowId: string | null = null;
    if (step.content_kind === "custom") {
      const agenda = await withAgenda(ctx, en, member, step.subject ?? "", step.body ?? "");
      subject = fill(step.subject ?? "", member, sender, agenda);
      bodyText = fill(step.body ?? "", member, sender, agenda);
    } else {
      const t = await aiText(ctx, en, step);
      const agenda = await withAgenda(ctx, en, member, t.body);
      subject = t.subject; bodyText = t.body.replace(new RegExp(AGENDA_RE.source, "gi"), agenda); messageRowId = t.messageId;
    }
    if (!subject.trim() || !bodyText.trim()) throw new StepError("No hay email personalizado generado para este lead.", "skip");
    // Las bajas y la lista «No contactar» ya se revisaron (assertNotSuppressed).
    // Una dirección que rebotó en duro desde un buzón propio tampoco recibe
    // más correos de campaña, con cualquiera de los dos proveedores.
    const bounced = await hardBounceOf(db, en.user_id, String(member.email));
    if (bounced) throw new StepError(`No se envía el email: ${bounced}. Sigue con el siguiente paso.`, "skip");
    if (resolveEmailProvider(sender, await emailSettingsFor(ctx, en.user_id)) === "mailboxes") {
      await sendStepFromMailboxes(ctx, en, campaign, member, step, subject, bodyText, messageRowId);
      return;
    }
    const auth = await apolloFor(ctx, en.user_id);
    if (!auth) throw new StepError("Email no está conectado: conecta tu cuenta de Apollo.", "hold");
    // La key compartida de la beta es OTRA cuenta de Apollo: enviar con ella
    // mandaría el correo desde el buzón del dueño de la plataforma, a nombre
    // de otra persona. El paso espera a que el usuario conecte su Apollo.
    if (auth.mode === "platform") throw new StepError("Email no está conectado: conecta tu cuenta de Apollo para enviar desde tu buzón.", "hold");
    let sent: ApolloSendResult;
    try {
      sent = await sendApolloEmail(db, auth, member, sender, subject, bodyText);
    } catch (e) {
      // 401/403 con credencial propia = token vencido/revocado: se reintenta cuando el usuario reconecte.
      const status = (e as apolloAuth.ApolloError)?.status;
      throw new StepError(apolloAuth.humanError(e), status === 401 || status === 403 ? "hold" : "fail");
    }
    const messageId = sent.messageId;
    const refs = { ...(en.provider_refs ?? {}), apollo_contact_id: sent.contactId, apollo_last_message_id: messageId };
    en.provider_refs = refs;
    await db.from("campaign_enrollments").update({ provider_refs: refs }).eq("id", en.id);
    await db.from("inbox_messages").insert({
      user_id: en.user_id, member_id: member.id, channel: "email", provider: "apollo", direction: "out",
      contact_ref: member.email, body: `Asunto: ${subject}\n\n${bodyText}`, provider_message_id: messageId, status: "sent", sent_at: ctx.now.toISOString(),
      provider_conversation_id: sent.threadId,
      campaign_id: campaign.id, enrollment_id: en.id,
      payload: { campaign_id: campaign.id, step_position: step.position, node_id: step.node_id, subject, provider_thread_id: sent.threadId, from_email: sent.fromEmail, apollo_mode: auth.mode },
    });
    await event(ctx, en, "email", "sent", { provider_message_id: messageId, detail: subject.slice(0, 200), step_position: step.position, node_id: step.node_id });
    if (messageRowId) await db.from("campaign_messages").update({ status: "sent", sent_at: ctx.now.toISOString() }).eq("id", messageRowId);
    ctx.sentToday.set(`${en.user_id}:email`, (await sentLast24h(ctx, en.user_id, "email")) + 1);
    if (["no_contactado", "en_campana"].includes(member.contact_status)) {
      await db.from("prospect_list_members").update({ contact_status: "saludo_enviado", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
    }
    await spendCredits(ctx, en);
  } else if (flowLib.isNativeLinkedin(step)) {
    // LinkedIn desde la cuenta propia (Unipile): el motor manda de verdad la
    // invitación (SIEMPRE sin nota: la nota es de LinkedIn Premium, decisión
    // del dueño 2026-11-04) o el mensaje (solo a un contacto: espera a que el
    // lead acepte la invitación que le mandó esta cadencia).
    const isMsg = step.channel === "linkedin_message";
    const { acc, rows: liRows, reassigned } = await linkedinSender(ctx, en, campaign);
    const env = unipile.unipileEnv();
    if (!env) throw new StepError("El envío desde tu cuenta de LinkedIn no está habilitado en la plataforma.", "hold");
    const block = liLimits.activeBlock(acc.config, ctx.now);
    // Con fecha (límite, ritmo, sesión reiniciándose) se reintenta justo al vencer.
    if (block) throw new StepError(block.reason + (block.until ? "" : " Vuelve a conectar tu cuenta de LinkedIn."), block.until ? "defer" : "hold", block.until);
    const url = dripify.canonicalLinkedinUrl(member.linkedin_url);
    if (!url) throw new StepError("El lead no tiene URL de LinkedIn: se omite el paso y sigue con el siguiente.", "skip");
    if (isMsg && !en.linkedin_connected_at) await waitForAcceptance(ctx, en);
    // Ritmo ANTES de tocar LinkedIn: leer el perfil también cuenta como actividad.
    const counts = await linkedinCounts(ctx, acc, liRows);
    const limits = liLimits.effectiveLimits(acc.config, acc.config?.connected_at, ctx.now);
    // El azar del espacio entre envíos sale del último envío: estable entre
    // corridas (si se sorteara en cada una, la espera real tendería al mínimo).
    const rand = counts.lastSendAt ? (Date.parse(counts.lastSendAt) % 1000) / 1000 : 0;
    const p = liLimits.pace(isMsg ? "message" : "invite", counts, limits, ctx.now, rand);
    if (!p.ok) throw new StepError(p.reason, "pace", p.retryAt);
    // La invitación no lleva texto: no se genera (ni se cobra) mensaje IA.
    const { body: rawText, messageId: aiRowId } = isMsg ? await linkedinText(ctx, en, step, member, sender) : { body: "", messageId: null };
    let profile: unipile.UnipileUser;
    try { profile = await unipile.resolveUser(env, acc.secret, url); } catch (e) { throw await unipileStepError(ctx, acc, e); }
    // La sesión responde: un reinicio anterior ya no cuenta para pedir reconectar.
    if (acc.config?.session_restart) {
      const config = await patchChannelConfig(ctx.db, acc.id, {}, ["session_restart"]);
      if (config) acc.config = config; else delete acc.config.session_restart;
    }
    if (!profile.providerId) throw new StepError("LinkedIn no encontró el perfil del lead.", "fail");
    const refs: Json = { ...(en.provider_refs ?? {}), unipile_provider_id: profile.providerId, unipile_linkedin_url: url, unipile_account_id: acc.id };
    // Su cuenta anterior ya no está: el chat era de aquella.
    if (reassigned) delete refs.unipile_chat_id;
    const patch: Json = { provider_refs: refs };
    if (profile.firstDegree && !en.linkedin_connected_at) { patch.linkedin_connected_at = ctx.now.toISOString(); en.linkedin_connected_at = patch.linkedin_connected_at; }
    en.provider_refs = refs;
    await db.from("campaign_enrollments").update(patch).eq("id", en.id);
    const meta = { step_position: step.position, node_id: step.node_id };
    const nowIso = ctx.now.toISOString();
    if (!isMsg) {
      if (profile.firstDegree) {
        await event(ctx, en, "linkedin", "connection_accepted", { detail: "Ya eran contactos en LinkedIn.", ...meta, payload: { via: "unipile", account_id: acc.id } });
        throw new StepError("Ya son contactos en LinkedIn: no hace falta la invitación.", "skip");
      }
      if (profile.invitationPending) throw new StepError("Ya hay una invitación de LinkedIn pendiente para este lead.", "skip");
      let r: { invitationId: string | null };
      try { r = await unipile.invite(env, acc.secret, profile.providerId, ""); } catch (e) { throw await unipileStepError(ctx, acc, e); }
      await event(ctx, en, "linkedin", "connection_sent", { provider_message_id: r.invitationId, detail: "Solicitud de conexión enviada (sin nota).", ...meta, payload: { via: "unipile", account_id: acc.id } });
      counts.invitesDay++; counts.invitesWeek++;
    } else {
      const text = rawText.trim();
      if (!text) throw new StepError("No hay mensaje de LinkedIn para este lead.", "skip");
      let r: { chatId: string | null; messageId: string | null };
      try {
        r = refs.unipile_chat_id
          ? { chatId: String(refs.unipile_chat_id), ...(await unipile.messageChat(env, String(refs.unipile_chat_id), text)) }
          : await unipile.messageUser(env, acc.secret, profile.providerId, text);
      } catch (e) { throw await unipileStepError(ctx, acc, e); }
      if (r.chatId && r.chatId !== refs.unipile_chat_id) {
        refs.unipile_chat_id = r.chatId;
        await db.from("campaign_enrollments").update({ provider_refs: refs }).eq("id", en.id);
      }
      // El aviso message_received de este mismo mensaje se descarta por el
      // índice único (provider, provider_message_id).
      await db.from("inbox_messages").insert({
        user_id: en.user_id, member_id: member.id, channel: "linkedin", provider: "unipile", direction: "out",
        contact_ref: url, body: text, provider_message_id: r.messageId, provider_conversation_id: r.chatId, status: "sent", sent_at: nowIso,
        campaign_id: campaign.id, enrollment_id: en.id,
        payload: { campaign_id: campaign.id, step_position: step.position, node_id: step.node_id, chat_id: r.chatId, provider_id: profile.providerId, account_id: acc.id },
      });
      await event(ctx, en, "linkedin", "sent", { provider_message_id: r.messageId, detail: text.slice(0, 200), ...meta, payload: { via: "unipile", account_id: acc.id } });
      counts.messagesDay++;
    }
    counts.lastSendAt = nowIso;
    if (aiRowId) await db.from("campaign_messages").update({ status: "sent", sent_at: nowIso }).eq("id", aiRowId);
    if (["no_contactado", "en_campana"].includes(member.contact_status)) {
      await db.from("prospect_list_members").update({ contact_status: isMsg ? "saludo_enviado" : "conexion_enviada", status_changed_at: nowIso }).eq("id", member.id);
    }
    await spendLinkedinSend(ctx, en, step.node_id);
    await spendCredits(ctx, en);
  } else if (flowLib.isLinkedin(step.channel)) {
    // Los dos pasos de LinkedIn hacen lo mismo con Dripify (subir el perfil a
    // una campaña), pero a campañas DISTINTAS: la de conexión solo manda la
    // invitación y la de mensaje solo manda un mensaje. Así la cadencia la
    // decide este motor paso a paso y una respuesta por cualquier canal la
    // detiene de verdad; una campaña de Dripify con su secuencia completa
    // seguiría sola aunque el lead ya hubiera contestado por WhatsApp.
    const isMsg = step.channel === "linkedin_message";
    const acc = await dripifyAccount(ctx, en.user_id);
    if (!acc) throw new StepError("LinkedIn no está conectado.", "hold");
    const url = dripify.canonicalLinkedinUrl(member.linkedin_url);
    if (!url) throw new StepError("El lead no tiene URL de LinkedIn: se omite el paso y sigue con el siguiente.", "skip");
    const target = await resolveLinkedinCampaign(ctx, en.user_id, acc, step);
    const campaignId = target.id;
    if (target.name && step.settings) step.settings = { ...step.settings, dripify_campaign_name: target.name };
    // Un mensaje de LinkedIn solo sale si el lead aceptó la conexión: Dripify
    // lo dejaría esperando para siempre dentro de su campaña.
    if (isMsg && !en.linkedin_connected_at) {
      throw new StepError("El lead todavía no aceptó la conexión de LinkedIn: se omite el mensaje y sigue con el siguiente paso.", "skip");
    }
    // Ya subido a ESA campaña de Dripify (p. ej. cadencia editada): no duplicar.
    // Se lleva una entrada por campaña porque un lead pasa por varias
    // (la de conexión y luego la de cada mensaje).
    const uploads: Json = { ...(en.provider_refs?.dripify_uploads ?? {}) };
    // Enrolamientos anteriores a dripify_uploads solo guardaban el último.
    if (!uploads[String(campaignId)] && Number(en.provider_refs?.dripify_campaign_id) === campaignId && en.provider_refs?.dripify_lead_list_id) {
      uploads[String(campaignId)] = { purpose: "connect", name: en.provider_refs?.dripify_campaign_name ?? null, lead_list_id: en.provider_refs.dripify_lead_list_id, at: en.provider_refs?.dripify_enrolled_at ?? null };
    }
    if (uploads[String(campaignId)]) {
      throw new StepError("El lead ya está en esa campaña de Dripify.", "skip");
    }
    let res: dripify.UploadResult;
    try {
      res = await dripify.uploadLeads(acc.secret, campaignId, [url], `px ${String(campaign.name).slice(0, 60)} ${ctx.now.toISOString().slice(0, 10)}`);
    } catch (e) {
      // 429 = límite de la key (se reintenta); 401/403/404 = credencial o plan (el
      // usuario debe arreglarlo); cualquier otro rechazo es de ESTE perfil.
      const st = e instanceof dripify.DripifyError ? e.status : 0;
      const mode: StepErrorMode = st === 429 ? "hold_short" : [401, 403, 404].includes(st) ? "hold" : "fail";
      throw new StepError(dripify.humanError(e), mode);
    }
    if (!res.accepted && !res.duplicates) throw new StepError("Dripify no aceptó el perfil (URL de LinkedIn inválida o lista en la blacklist).", "fail");
    uploads[String(campaignId)] = {
      purpose: isMsg ? "message" : "connect",
      name: step.settings?.dripify_campaign_name ?? null,
      lead_list_id: res.leadListId,
      node_id: step.node_id,
      at: ctx.now.toISOString(),
    };
    const refs = {
      ...(en.provider_refs ?? {}),
      dripify_uploads: uploads,
      dripify_campaign_id: campaignId,
      dripify_campaign_name: step.settings?.dripify_campaign_name ?? null,
      dripify_lead_list_id: res.leadListId,
      dripify_linkedin_url: url,
      dripify_enrolled_at: ctx.now.toISOString(),
    };
    en.provider_refs = refs;
    await db.from("campaign_enrollments").update({ provider_refs: refs }).eq("id", en.id);
    await event(ctx, en, "linkedin", "queued", {
      detail: res.duplicates && !res.accepted
        ? "El perfil ya estaba en Dripify; sigue la campaña de allá."
        : `Enrolado en la campaña de Dripify «${step.settings?.dripify_campaign_name ?? campaignId}». Dripify ${isMsg ? "enviará el mensaje" : "enviará la conexión"}.`,
      payload: uploads[String(campaignId)],
      step_position: step.position,
      node_id: step.node_id,
    });
    ctx.sentToday.set(`${en.user_id}:linkedin`, (await sentLast24h(ctx, en.user_id, "linkedin")) + 1);
    if (["no_contactado", "en_campana"].includes(member.contact_status)) {
      await db.from("prospect_list_members").update({ contact_status: isMsg ? "saludo_enviado" : "conexion_enviada", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
    }
    await spendCredits(ctx, en);
  } else if (step.channel === "call") {
    await executeCallStep(ctx, en, campaign, member, step);
  } else {
    throw new StepError(`Canal desconocido en la cadencia: ${step.channel}.`, "skip");
  }
}

/**
 * Paso de email por los buzones propios del usuario (_shared/mailbox-send.ts):
 * rotación, tope por buzón, mismo hilo en los seguimientos y List-Unsubscribe.
 * La Bandeja (inbox_messages, provider 'mailbox') y email_sends los escribe
 * sendViaMailboxes; acá quedan el evento, las referencias y el cobro, igual
 * que con Apollo. Respuestas y rebotes los registra mailbox-sync.
 */
async function sendStepFromMailboxes(ctx: Ctx, en: Json, campaign: Json, member: Json, step: StepLike, subject: string, bodyText: string, messageRowId: string | null) {
  const db = ctx.db;
  const sender = campaign.sender ?? {};
  let out;
  try {
    out = await sendViaMailboxes(db, {
      userId: en.user_id, member, to: String(member.email), subject, text: bodyText, kind: "campaign",
      campaignId: campaign.id, enrollmentId: en.id,
      allowIds: Array.isArray(sender.mailbox_ids) ? sender.mailbox_ids.map(String) : null,
      newThread: !!step.settings?.email_new_thread,
      senderName: sender.name || null,
      now: ctx.now,
      inboxPayload: { campaign_id: campaign.id, step_position: step.position, node_id: step.node_id },
    });
  } catch (e) {
    if (e instanceof MailboxError) {
      // Rechazo del destinatario en el envío (550 en RCPT, dirección inválida):
      // el paso queda `failed` y el lead sigue con el siguiente.
      const mode: StepErrorMode = e.kind === "auth" || e.kind === "config" ? "hold" : e.kind === "temporary" ? "hold_short" : "fail";
      throw new StepError(e.message, mode);
    }
    throw e;
  }
  if (!out.ok) {
    if (out.suppressed) throw new StepError(out.reason + " Sigue con el siguiente paso.", "skip");
    if (out.noMailbox) throw new StepError("Email no está conectado: conecta un buzón propio (Campañas → Email) o vuelve a enviar con Apollo.", "hold");
    if (out.retryAt) throw new StepError(out.reason, "defer", out.retryAt);
    throw new StepError(out.reason, "skip");
  }
  const messageId = String(out.send.message_id);
  const refs = { ...(en.provider_refs ?? {}), email_provider: "mailboxes", mailbox_id: out.mailbox.id, email_last_message_id: messageId };
  en.provider_refs = refs;
  await db.from("campaign_enrollments").update({ provider_refs: refs }).eq("id", en.id);
  await event(ctx, en, "email", "sent", { provider_message_id: messageId, detail: `${String(out.send.subject ?? subject).slice(0, 160)} · desde ${out.mailbox.email}`, step_position: step.position, node_id: step.node_id, payload: { provider: "mailbox", mailbox_id: out.mailbox.id } });
  if (messageRowId) await db.from("campaign_messages").update({ status: "sent", sent_at: ctx.now.toISOString() }).eq("id", messageRowId);
  ctx.sentToday.set(`${en.user_id}:email`, (await sentLast24h(ctx, en.user_id, "email")) + 1);
  if (["no_contactado", "en_campana"].includes(member.contact_status)) {
    await db.from("prospect_list_members").update({ contact_status: "saludo_enviado", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
  }
  await spendCredits(ctx, en);
}

/**
 * Paso `call`: no envía nada. Crea UNA tarea para el SDR (call_tasks) con el
 * guion y deja la cadencia esperando su resultado (lo fija la edge function
 * telephony al marcar el resultado, que además adelanta next_run_at). Vencido
 * settings.call_wait_days sin llamada, la tarea expira y el paso se omite.
 * «Reunión agendada» y «No interesado» detienen el enrolamiento desde
 * _shared/telephony/store.ts; el resto sigue y alimenta call_answered /
 * call_voicemail.
 */
async function executeCallStep(ctx: Ctx, en: Json, campaign: Json, member: Json, step: StepLike) {
  const db = ctx.db;
  if (!step.node_id) throw new StepError("El paso no tiene id de nodo: edita la cadencia de la campaña.", "skip");
  const node = flowLib.find(flowLib.normalize(campaign.flow), step.node_id)?.node;
  const days = node && node.type === "action" ? flowLib.callWaitDays(node) : 3;
  const { data: task } = await db.from("call_tasks").select("id, status, expires_at, outcome")
    .eq("enrollment_id", en.id).eq("node_id", step.node_id).maybeSingle();
  if (task) {
    if (task.status === "done") return; // hubo resultado: la cadencia sigue
    if (task.status === "skipped") throw new StepError("El SDR saltó la llamada: sigue con el siguiente paso.", "skip");
    if (task.status === "canceled") throw new StepError("La tarea de llamar se canceló.", "skip");
    if (task.status === "expired" || new Date(task.expires_at) <= ctx.now) {
      await db.from("call_tasks").update({ status: "expired", completed_at: ctx.now.toISOString() }).eq("id", task.id).eq("status", "pending");
      throw new StepError(`Nadie llamó en ${days === 1 ? "1 día" : days + " días"}: se omite la llamada y sigue la cadencia.`, "skip");
    }
    const retry = new Date(Math.min(new Date(task.expires_at).getTime(), ctx.now.getTime() + 60 * 60 * 1000));
    throw new StepError("Esperando la llamada del SDR.", "wait_call", retry);
  }

  const to = toE164(member.phone, member.country);
  if (!to) throw new StepError("El lead no tiene teléfono revelado: se omite la llamada y sigue con el siguiente paso.", "skip");
  // La lista de supresión ya la revisó assertNotSuppressed (canal phone); aquí
  // se cruza además el número normalizado, el mismo que marcará el dialer.
  const dnc = await checkDoNotCall(ctx.db, to, { userId: en.user_id, country: countryOfE164(to), contactStatus: member.contact_status, member });
  if (dnc.blocked) throw new StepError((dnc.reason ?? "El número está en tu lista «No contactar».") + " Se omite la llamada.", dnc.source === "error" ? "hold_short" : "skip");

  // Guion: el propio del paso o el IA de campaign_messages (lo prepara el pase
  // "preparar" 24 h antes). Si la IA falló, la tarea sale igual sin guion: la
  // llamada no depende de él.
  let script: string | null = null;
  if (step.content_kind === "custom") {
    script = fill(String(step.body ?? ""), member, campaign.sender ?? {});
  } else {
    try {
      script = (await aiText(ctx, en, step)).body;
    } catch (e) {
      if (e instanceof StepError && (e.mode === "wait" || e.mode === "wait_short")) throw e;
    }
  }
  const expires = new Date(ctx.now.getTime() + days * 24 * 60 * 60 * 1000);
  const { error } = await db.from("call_tasks").insert({
    user_id: en.user_id, member_id: member.id, campaign_id: campaign.id, enrollment_id: en.id, node_id: step.node_id,
    script, status: "pending", due_at: ctx.now.toISOString(), expires_at: expires.toISOString(),
  });
  if (error && !/duplicate|unique/i.test(error.message)) throw new StepError("No se pudo crear la tarea de llamar: " + error.message, "hold_short");
  await db.from("campaign_messages").update({ status: "sent", sent_at: ctx.now.toISOString() }).eq("enrollment_id", en.id).eq("node_id", step.node_id).eq("status", "approved");
  await event(ctx, en, "phone", "task_created", {
    detail: `Llamar a ${member.name ?? "el lead"} (${to}). La cadencia espera el resultado hasta ${days === 1 ? "1 día" : days + " días"}.`,
    step_position: step.position, node_id: step.node_id,
  });
  if (["no_contactado"].includes(member.contact_status)) {
    await db.from("prospect_list_members").update({ contact_status: "en_campana", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
  }
  await spendCredits(ctx, en);
  throw new StepError("Esperando la llamada del SDR.", "wait_call", new Date(Math.min(expires.getTime(), ctx.now.getTime() + 60 * 60 * 1000)));
}

/**
 * Lista de supresión (_shared/suppression.ts): un lead suprimido en el canal
 * del paso lo salta con el motivo y sigue la cadencia, igual que cuando le
 * falta el dato. Si la lista no se pudo leer, el paso espera 1 h: nunca se
 * envía a ciegas. Sin la migración aplicada, todo sigue como antes.
 */
async function assertNotSuppressed(ctx: Ctx, en: Json, member: Json, step: StepLike) {
  const channel = channelKey(step.channel) as suppression.SuppressionChannel;
  if (!suppression.SUPPRESSION_CHANNELS.includes(channel)) return;
  const r = await suppression.isSuppressed(ctx.db, en.user_id, channel, suppression.contactOfMember(member));
  if (r.error) throw new StepError("No se pudo comprobar la lista de supresión: " + r.error, "hold_short");
  if (r.suppressed) throw new StepError(r.reason!, "skip");
}

/** Comprobaciones previas comunes: ventana, tope diario, lead vigente. Devuelve el miembro o null si ya se resolvió el enrolamiento. */
async function preflight(ctx: Ctx, en: Json, campaign: Json, step: StepLike): Promise<Json | null> {
  const win = windowCheck(campaign, ctx.now);
  if (!win.ok) { await finish(ctx, en, { status: "active", next_run_at: win.retryAt?.toISOString() ?? null }); return null; }

  const ch = channelKey(step.channel);
  const caps = campaign.daily_caps ?? {};
  // LinkedIn no tiene tope aquí: con Dripify lo decide Dripify (Activity
  // Control) y desde la cuenta propia lo aplica el paso nativo por CUENTA
  // (_shared/linkedin-limits.ts). daily_caps.linkedin se ignora siempre.
  let cap = ch === "linkedin" ? 0 : Number(caps[ch] ?? 0);
  let guardReason = "";
  // El tope del canal de WhatsApp (config.daily_cap, desde la tarjeta del canal)
  // manda sobre el de la campaña: el conteo ya junta todas las campañas.
  if (ch === "whatsapp") {
    const wa = await whatsappAccount(ctx, en.user_id);
    const chanCap = wa?.config?.daily_cap;
    if (chanCap !== undefined && chanCap !== null && Number.isFinite(Number(chanCap))) cap = Number(chanCap);
    // Guardián de envíos (_shared/channel-guard.ts): un número recién
    // conectado sube su volumen de a poco (20 el primer día, +30 % por día
    // hasta el 80 % de su nivel de Meta) y con la calidad en amarillo va a la
    // mitad. Si ese tope es el más bajo, manda y el motivo lo dice.
    const g = wa ? channelGuard.whatsappGuardCap(wa, ctx.now) : null;
    if (g && (cap <= 0 || g.cap < cap)) { cap = g.cap; guardReason = g.reason; }
  }
  if (cap > 0) {
    const used = await sentLast24h(ctx, en.user_id, ch);
    if (used >= cap && guardReason) {
      await finish(ctx, en, {
        status: "active",
        next_run_at: new Date(ctx.now.getTime() + 60 * 60 * 1000).toISOString(),
        error_detail: `${guardReason} Mira el avance en Warm Up.`,
      });
      return null;
    }
    if (used >= cap) {
      // El motivo queda a la vista: antes el lead decía "se envía en 1 hora"
      // sin explicar que el tope diario de la campaña lo estaba reteniendo.
      const label = ch === "whatsapp" ? "WhatsApp" : "email";
      await finish(ctx, en, {
        status: "active",
        next_run_at: new Date(ctx.now.getTime() + 60 * 60 * 1000).toISOString(),
        error_detail: `Tope diario de ${label} alcanzado (${cap} en 24 h). ${ch === "whatsapp" ? "Súbelo en Campañas → WhatsApp → Configuración" : `Sube «Máx. ${label} / día» en la campaña`} para enviar ya.`,
      });
      return null;
    }
  }
  const { data: member } = await ctx.db.from("prospect_list_members").select("*").eq("id", en.member_id).maybeSingle();
  if (!member) { await finish(ctx, en, { status: "error", error_detail: "El lead ya no existe en la lista." }); return null; }
  if (member.contact_status === "dado_de_baja") {
    await finish(ctx, en, { status: "unsubscribed", next_run_at: null, stop_reason: "El lead está dado de baja." });
    return null;
  }
  // Reglas del país del lead (_shared/contact-rules.ts; hoy Colombia, Ley
  // 2300): horario legal en hora local + un envío de campaña por día y por
  // lead, en cualquier canal y cualquier campaña. Se suman a la ventana de la
  // campaña; el paso espera, no se omite.
  const rule = contactRules.countryRuleFor(member);
  if (rule) {
    let sentToday = 0;
    if (contactRules.isAllowed(rule, ctx.now)) {
      const { count, error } = await ctx.db.from("campaign_events").select("id", { count: "exact", head: true })
        .eq("user_id", en.user_id).eq("member_id", member.id).in("type", contactRules.CONTACT_EVENT_TYPES)
        .gte("created_at", contactRules.startOfDay(rule, ctx.now).toISOString());
      // Sin poder contar, se espera una hora: nunca un segundo envío a ciegas.
      if (error) {
        await finish(ctx, en, { status: "active", next_run_at: new Date(ctx.now.getTime() + 60 * 60 * 1000).toISOString(), error_detail: `${rule.law}: no se pudo comprobar los envíos de hoy; se reintenta en 1 hora.` });
        return null;
      }
      sentToday = count ?? 0;
    }
    const d = contactRules.checkContactRules(rule, ctx.now, sentToday);
    if (!d.ok) {
      await finish(ctx, en, { status: "active", next_run_at: d.retryAt!.toISOString(), error_detail: d.reason });
      return null;
    }
  }
  return member;
}

/** Error de un paso → evento + qué hacer con el enrolamiento. Devuelve true si hay que avanzar. */
async function handleStepError(ctx: Ctx, en: Json, step: StepLike, e: unknown): Promise<boolean> {
  const err = e instanceof StepError ? e : new StepError((e as Error)?.message || String(e), "stop");
  const ch = channelKey(step.channel);
  const mode = err.mode as string;
  if (mode !== "wait_short" && mode !== "pace") console.warn("[campaign-run]", en.id, step.channel, err.mode, err.message);
  const meta = { step_position: step.position, node_id: step.node_id };
  if (mode === "skip") {
    await event(ctx, en, ch, "skipped", { detail: err.message, ...meta });
    return true;
  }
  if (mode === "fail") {
    // El proveedor rechazó este envío concreto: queda el evento y el lead
    // sigue con el siguiente paso (los otros canales no se pierden).
    await event(ctx, en, ch, "failed", { detail: err.message + " Se sigue con el siguiente paso.", ...meta });
    return true;
  }
  if (mode === "hold" || mode === "hold_short") {
    // Algo que el usuario debe arreglar (plantilla sin aprobar, canal sin
    // conectar, campaña de LinkedIn sin vincular): se reintenta y se deja
    // constancia una vez por motivo.
    const hours = mode === "hold" ? 6 : 1;
    if (en.error_detail !== err.message) await event(ctx, en, ch, "skipped", { detail: err.message + ` Se reintenta en ${hours === 1 ? "1 hora" : hours + " horas"}.`, ...meta });
    await finish(ctx, en, { status: "active", next_run_at: new Date(ctx.now.getTime() + hours * 60 * 60 * 1000).toISOString(), error_detail: err.message });
    return false;
  }
  if (mode === "pace") {
    await finish(ctx, en, { status: "active", next_run_at: (err.retryAt ?? new Date(ctx.now.getTime() + 60 * 60 * 1000)).toISOString(), error_detail: err.message });
    return false;
  }
  if (mode === "defer") {
    // Sin evento: el motivo queda a la vista en el enrolamiento y se reintenta
    // a la hora exacta en que el buzón vuelve a estar libre.
    const at = err.retryAt && err.retryAt > ctx.now ? err.retryAt : new Date(ctx.now.getTime() + 15 * 60 * 1000);
    await finish(ctx, en, { status: "active", next_run_at: at.toISOString(), error_detail: err.message });
    return false;
  }
  if (mode === "wait_call") {
    await finish(ctx, en, { status: "active", next_run_at: (err.retryAt ?? new Date(ctx.now.getTime() + 60 * 60 * 1000)).toISOString(), error_detail: null });
    return false;
  }
  if (mode === "wait" || mode === "wait_short") {
    // Espera un mensaje IA (aprobación humana o generación en curso): sin
    // evento repetido cada vez, solo cuando cambia el motivo.
    const retryMs = mode === "wait" ? 60 * 60 * 1000 : 2 * 60 * 1000;
    if (en.error_detail !== err.message && mode === "wait") await event(ctx, en, ch, "skipped", { detail: err.message, ...meta });
    await finish(ctx, en, { status: "active", next_run_at: new Date(ctx.now.getTime() + retryMs).toISOString(), error_detail: err.message });
    return false;
  }
  await event(ctx, en, ch, "failed", { detail: err.message, ...meta });
  await finish(ctx, en, { status: "error", error_detail: err.message, stop_reason: "Fallo de envío." });
  return false;
}

// ── Camino con grafo (campaigns.flow) ───────────────────────────────────────

/** Cuánto espera un lead cuya celda de Columna IA sigue en cola, y hasta cuándo. */
const AI_COLUMN_WAIT_MS = 15 * 60 * 1000;
const AI_COLUMN_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

async function evalCondition(ctx: Ctx, en: Json, node: flowLib.ConditionNode): Promise<boolean | "wait"> {
  const db = ctx.db;
  const check = node.check;
  const hasEvent = async (types: string[], channel?: string) => {
    let q = db.from("campaign_events").select("id", { count: "exact", head: true }).eq("enrollment_id", en.id).in("type", types);
    if (channel) q = q.eq("channel", channel);
    const { count } = await q;
    return (count ?? 0) > 0;
  };
  switch (check) {
    // LinkedIn: lo reporta Dripify (webhook o el pase de sincronización).
    case "linkedin_connection_sent": return !!en.linkedin_connected_at || await hasEvent(["connection_sent"], "linkedin");
    case "linkedin_connected": return !!en.linkedin_connected_at;
    // WhatsApp: recibos de WATI. Leído o respondido implica entregado.
    case "whatsapp_delivered": return await hasEvent(["delivered", "read", "replied"], "whatsapp");
    case "whatsapp_read": return await hasEvent(["read", "replied"], "whatsapp");
    // Email: nadie confirma la entrega real de un correo, solo el rebote, así
    // que "entregado" = salió y el proveedor no lo marcó fallido.
    case "email_delivered": return await hasEvent(["sent"], "email") && !(await hasEvent(["failed"], "email"));
    case "email_opened": return await hasEvent(["opened"], "email");
    case "email_bounced": return await hasEvent(["failed"], "email");
    // Cualquier señal de interés, del canal que sea.
    case "engaged_any":
      return !!en.linkedin_connected_at || await hasEvent(["opened", "read", "replied", "connection_accepted"]);
    // Llamada: el resultado de la última llamada de ESTA cadencia (evento
    // `called` que escribe _shared/telephony/store.ts al marcarlo).
    case "call_answered":
    case "call_voicemail": {
      const { data } = await db.from("campaign_events").select("payload")
        .eq("enrollment_id", en.id).eq("channel", "phone").eq("type", "called")
        .order("created_at", { ascending: false }).limit(1);
      const outcome = data?.[0]?.payload?.outcome;
      return check === "call_answered" ? outcome === "answered" : outcome === "voicemail";
    }
    case "has_phone":
    case "has_email":
    case "has_linkedin": {
      const { data: m } = await db.from("prospect_list_members").select("phone, email, linkedin_url").eq("id", en.member_id).maybeSingle();
      if (!m) return false;
      if (check === "has_phone") return !!wati.digits(m.phone);
      if (check === "has_email") return hasEmail(m);
      return !!dripify.canonicalLinkedinUrl(m.linkedin_url);
    }
    // Columna IA de Listas (2026-10-17): la celda de ESTE lead en esa columna.
    // Sin la tabla (migración sin aplicar) o sin celda → No.
    case "ai_column": {
      const rule = node.settings?.ai_column ?? null;
      if (!rule) return false;
      const { data: cell, error } = await db.from("list_ai_cells")
        .select("status, value_bool, value_num, value_text")
        .eq("column_id", rule.column_id).eq("member_id", en.member_id).eq("user_id", en.user_id)
        .maybeSingle();
      if (error) { console.warn("[campaign-run] ai_column:", error.message); return false; }
      if (aiColumnPending(cell)) {
        // La respuesta viene en camino: esperar, pero no para siempre (la
        // cola sin cron o detenida a medias no deja al lead clavado). Se
        // cuenta desde que la condición debía evaluarse.
        const base = Date.parse(en.last_action_at || en.started_at || "") || ctx.now.getTime();
        const dueAt = base + flowLib.delayMs(node);
        if (ctx.now.getTime() - dueAt > AI_COLUMN_MAX_WAIT_MS) return false;
        return "wait";
      }
      return aiColumnMatches(rule, cell);
    }
  }
  return false;
}

/**
 * Mueve el enrolamiento al nodo `next`. `base` es desde cuándo cuenta la
 * espera (la acción que acaba de terminar, o el enrolamiento), y
 * `prevScheduledAt` la hora programada del nodo anterior (para with_prev).
 */
async function moveTo(ctx: Ctx, en: Json, flow: flowLib.Flow, next: flowLib.FlowNode | null, base: Date, prevScheduledAt: Date | null, extra: Json = {}) {
  if (!next) { await completeEnrollment(ctx, en, "Cadencia terminada sin respuesta."); return; }
  let due: number;
  if (next.type === "action" && next.delay.mode === "with_prev") due = (prevScheduledAt ?? base).getTime();
  else due = base.getTime() + flowLib.delayMs(next);
  due = Math.max(due, ctx.now.getTime());
  const patch: Json = {
    status: "active",
    next_node_id: next.id,
    next_run_at: new Date(due).toISOString(),
    error_detail: null,
    ...extra,
  };
  if (next.type === "action") patch.next_position = Math.max(0, flowLib.ordinal(flow, next.id));
  await finish(ctx, en, patch);
}

async function runFlow(ctx: Ctx, en: Json, campaign: Json, flow: flowLib.Flow) {
  let loc = flowLib.find(flow, en.next_node_id);
  if (!loc) {
    // El nodo ya no existe (cadencia editada) o el enrolamiento es anterior al
    // grafo: se sigue por el ordinal del paso pendiente.
    const acts = flowLib.actions(flow);
    const fallback = acts[Number(en.next_position ?? 0)] ?? null;
    if (!fallback) { await completeEnrollment(ctx, en, "La cadencia ya no tiene ese paso."); return; }
    if (en.next_node_id) {
      await event(ctx, en, "system", "skipped", { detail: `El paso ya no existe en la cadencia; sigue en el paso ${Number(en.next_position ?? 0) + 1}.`, node_id: fallback.id });
    }
    en.next_node_id = fallback.id;
    await ctx.db.from("campaign_enrollments").update({ next_node_id: fallback.id }).eq("id", en.id);
    loc = flowLib.find(flow, fallback.id)!;
  }
  const node = loc.node;

  if (node.type === "condition") {
    const result = await evalCondition(ctx, en, node);
    if (result === "wait") {
      const detail = `Esperando la respuesta de la columna IA «${node.settings?.ai_column?.column_name || "columna IA"}» para este lead.`;
      if (en.error_detail !== detail) await event(ctx, en, "system", "skipped", { detail: detail + " Se vuelve a mirar en 15 minutos.", node_id: node.id });
      await finish(ctx, en, { status: "active", next_run_at: new Date(ctx.now.getTime() + AI_COLUMN_WAIT_MS).toISOString(), error_detail: detail });
      return;
    }
    const yes = result;
    const branch = yes ? "yes" : "no";
    const path = Array.isArray(en.branch_path) ? en.branch_path : [];
    await event(ctx, en, "system", "branched", { detail: `${node.check === "ai_column" ? `Columna IA «${node.settings?.ai_column?.column_name || "?"}»` : node.check}: ${yes ? "Sí" : "No"}`, node_id: node.id, payload: { check: node.check, branch } });
    const next = flowLib.enterBranch(flow, node.id, branch);
    const base = en.last_action_at ? new Date(en.last_action_at) : new Date(en.started_at);
    await moveTo(ctx, en, flow, next, base, null, { branch_path: [...path, { node_id: node.id, check: node.check, branch, at: ctx.now.toISOString() }] });
    return;
  }

  // Paso pausado por el bucle de aprendizaje (learning-loop: 0 respuestas en
  // N envíos mientras el resto de la campaña sí respondía): se omite con
  // evento y el lead sigue con el siguiente. El usuario lo reactiva desde el
  // detalle de la campaña (settings.learning.paused = false).
  const learning = (node.settings && typeof node.settings === "object") ? (node.settings as Json).learning : null;
  if (learning && learning.paused) {
    await event(ctx, en, channelKey(node.channel), "skipped", { detail: "Paso pausado por aprendizaje: " + (learning.reason || "no obtuvo respuestas."), node_id: node.id, step_position: flowLib.ordinal(flow, node.id) });
    const nextNode = flowLib.nextAfter(flow, node.id);
    await moveTo(ctx, en, flow, nextNode, ctx.now, en.next_run_at ? new Date(en.next_run_at) : ctx.now, {});
    return;
  }

  const step = stepFromNode(flow, node);
  const member = await preflight(ctx, en, campaign, step);
  if (!member) return;
  const scheduled = en.next_run_at ? new Date(en.next_run_at) : ctx.now;
  let advance = true;
  let executed = false;
  try {
    await assertNotSuppressed(ctx, en, member, step);
    await executeStep(ctx, en, campaign, member, step);
    executed = true;
  } catch (e) {
    advance = await handleStepError(ctx, en, step, e);
  }
  if (!advance) return;
  const next = flowLib.nextAfter(flow, node.id);
  await moveTo(ctx, en, flow, next, ctx.now, scheduled, executed ? { last_action_at: ctx.now.toISOString() } : {});
}

async function runOne(ctx: Ctx, en: Json) {
  const { data: campaign, error: campErr } = await ctx.db.from("campaigns").select("*").eq("id", en.campaign_id).maybeSingle();
  // Un fallo transitorio de la consulta no es "la campaña no existe": se
  // suelta el enrolamiento y se reintenta en la próxima corrida (9 leads
  // quedaron en error por esto el 2026-09-02).
  if (campErr) { console.warn("[campaign-run] campaign fetch", en.campaign_id, campErr.message); await finish(ctx, en, { status: "active" }); return; }
  if (!campaign) { await finish(ctx, en, { status: "error", error_detail: "La campaña ya no existe." }); return; }
  if (campaign.status !== "active") { await finish(ctx, en, { status: "active" }); return; }
  const flow = flowLib.normalize(campaign.flow);
  if (!flow.nodes.length) { await completeEnrollment(ctx, en, "La campaña no tiene pasos."); return; }
  await runFlow(ctx, en, campaign, flow);
}

// ── Pase "preparar": mensajes IA por paso ───────────────────────────────────

async function generateStepMessage(ctx: Ctx, en: Json, campaign: Json, node: flowLib.ActionNode): Promise<{ subject: string; body: string }> {
  const url = Deno.env.get("SUPABASE_URL")! + "/functions/v1/generate-outreach";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  // Lo ya enviado a este lead (cualquier campaña): la IA no repite aperturas.
  const { data: prev } = await ctx.db
    .from("inbox_messages")
    .select("channel, body, sent_at")
    .eq("member_id", en.member_id)
    .eq("direction", "out")
    .or("payload->>type.is.null,payload->>type.neq.reaction") // una reacción no es un mensaje enviado
    .order("sent_at", { ascending: false })
    .limit(5);
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(90_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + serviceKey },
    body: JSON.stringify({
      mode: "step",
      user_id: en.user_id,
      member_id: en.member_id,
      campaign_id: campaign.id,
      node_id: node.id,
      channel: node.channel,
      angle: node.content.angle ?? "valor",
      instructions: node.content.instructions ?? "",
      sender: campaign.sender ?? {},
      previous: (prev ?? []).map((m: Json) => ({ channel: m.channel, body: String(m.body ?? "").slice(0, 1200), sent_at: m.sent_at })).reverse(),
    }),
  });
  const text = await res.text();
  let data: Json = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  if (!res.ok) {
    const detail = data?.error === "insufficient_credits" ? "Sin créditos suficientes para generar el mensaje IA." : String(data?.detail || data?.error || `HTTP ${res.status}`);
    throw new Error(detail);
  }
  const body = String(data?.body ?? "").trim();
  if (!body) throw new Error("La IA no devolvió el mensaje.");
  return { subject: String(data?.subject ?? "").trim(), body };
}

async function preparePending(ctx: Ctx): Promise<number> {
  const db = ctx.db;
  const started = Date.now();
  const horizon = new Date(ctx.now.getTime() + PREPARE_AHEAD_MS).toISOString();
  const { data: ens } = await db
    .from("campaign_enrollments")
    .select("id, campaign_id, member_id, user_id, next_node_id, next_position, started_at, last_inbound_whatsapp_at, linkedin_connected_at, campaigns!inner(status)")
    .eq("status", "active")
    .eq("campaigns.status", "active")
    .not("next_node_id", "is", null)
    .lte("next_run_at", horizon)
    .order("next_run_at", { ascending: true })
    .limit(300);
  let generated = 0;
  for (const en of (ens ?? []) as Json[]) {
    if (generated >= PREPARE_BATCH || Date.now() - started > PREPARE_BUDGET_MS) break;
    const campaign = await campaignById(ctx, en.campaign_id);
    if (!campaign || campaign.status !== "active") continue;
    const flow = flowLib.normalize(campaign.flow);
    const loc = flowLib.find(flow, en.next_node_id);
    if (!loc || loc.node.type !== "action") continue;
    const node = loc.node;
    // La invitación de LinkedIn sale sin nota: no hay mensaje que generar.
    if (node.content.kind !== "ai" || !flowLib.hasStepText(node) || !(["email", "whatsapp", "call"].includes(node.channel) || flowLib.isNativeLinkedin(node))) continue;
    // Un mensaje de LinkedIn solo sale a un contacto: sin conexión aceptada se omitirá.
    if (node.channel === "linkedin_message" && !en.linkedin_connected_at) continue;
    // WhatsApp libre solo con sesión abierta: no gastar créditos si el paso se va a omitir.
    if (node.channel === "whatsapp") {
      const last = en.last_inbound_whatsapp_at ? new Date(en.last_inbound_whatsapp_at).getTime() : 0;
      if (!last || ctx.now.getTime() - last > WHATSAPP_SESSION_MS) continue;
    }
    // Sin el dato del canal el paso se omite: tampoco se gasta en generarlo.
    const { data: mem } = await db.from("prospect_list_members").select("email, phone, linkedin_url").eq("id", en.member_id).maybeSingle();
    if (!mem) continue;
    if (flowLib.isLinkedin(node.channel) && !dripify.canonicalLinkedinUrl(mem.linkedin_url)) continue;
    if (node.channel === "email" && !hasEmail(mem)) continue;
    if ((node.channel === "whatsapp" || node.channel === "call") && !wati.digits(mem.phone)) continue;
    const { count } = await db.from("campaign_messages").select("id", { count: "exact", head: true }).eq("enrollment_id", en.id).eq("node_id", node.id);
    if ((count ?? 0) > 0) continue;

    // `channel` con la misma clave que los eventos (linkedin_connect /
    // linkedin_message → linkedin, call → phone): el CHECK de la tabla solo
    // admite whatsapp/email/linkedin/phone. Con el nombre del paso el guardado
    // fallaba en silencio, el paso esperaba «Generando…» para siempre y cada
    // corrida volvía a generar (y cobrar) el mismo mensaje (2026-11-04).
    const base = { enrollment_id: en.id, campaign_id: campaign.id, member_id: en.member_id, user_id: en.user_id, node_id: node.id, channel: channelKey(node.channel), angle: node.content.angle ?? null };
    generated++;
    try {
      const out = await generateStepMessage(ctx, en, campaign, node);
      const { error: saveErr } = await db.from("campaign_messages").upsert({
        ...base, subject: out.subject, body: out.body,
        status: campaign.review_required ? "draft" : "approved",
        approved_at: campaign.review_required ? null : ctx.now.toISOString(),
      }, { onConflict: "enrollment_id,node_id", ignoreDuplicates: true });
      if (saveErr) {
        // El mensaje ya se cobró y no quedó guardado: se devuelve y la fila
        // pasa a error (el paso se omite con el motivo) en vez de regenerarlo
        // y cobrarlo en cada corrida.
        console.error("[campaign-run] prepare save", en.id, node.id, saveErr.message);
        await credits.refundCredits(db, en.user_id, CREDIT_COSTS.outreach_step, "outreach_message_refund");
        throw new Error("No se pudo guardar el mensaje IA: " + saveErr.message);
      }
      await event(ctx, en, channelKey(node.channel), "generated", {
        detail: (campaign.review_required ? "Mensaje IA listo para tu revisión: " : "Mensaje IA generado: ") + (out.subject || out.body).slice(0, 160),
        node_id: node.id, step_position: en.next_position,
      });
    } catch (e) {
      const detail = String((e as Error)?.message ?? e).slice(0, 300);
      console.warn("[campaign-run] prepare", en.id, node.id, detail);
      await db.from("campaign_messages").upsert({ ...base, status: "error", error_detail: detail }, { onConflict: "enrollment_id,node_id", ignoreDuplicates: true });
    }
  }
  return generated;
}

// ── Sincronización con Apollo (estado de los emails) ────────────────────────
// Apollo no avisa por webhook cuando un contacto abre o responde un email
// individual: se consulta emailer_messages/search por lotes de ids y se
// traduce a nuestros eventos. Cada email se revisa como mucho cada 15 min
// durante 14 días; después de una respuesta o un rebote ya no se consulta.

async function handleEmailReply(ctx: Ctx, ev: Json, msg: Json | null, preloaded?: { body: string; subject: string; at: string | null }) {
  const db = ctx.db;
  const { data: en } = await db.from("campaign_enrollments").select("*").eq("id", ev.enrollment_id).maybeSingle();
  if (!en) return;
  const patch: Json = {};
  if (["active", "processing", "paused"].includes(en.status)) {
    patch.status = "replied";
    patch.stop_reason = "Respondió por email.";
    patch.next_run_at = null;
  }
  if (!en.replied_at) { patch.replied_at = ctx.now.toISOString(); patch.replied_channel = "email"; }
  if (Object.keys(patch).length) await db.from("campaign_enrollments").update(patch).eq("id", en.id);
  await event(ctx, en, "email", "replied", { provider_message_id: ev.provider_message_id, detail: preloaded ? "Respuesta encontrada en el buzón de Gmail." : "Respuesta registrada por Apollo.", step_position: ev.step_position, node_id: ev.node_id });
  // El texto del lead solo existe en el buzón: se intenta leer del hilo de
  // Gmail (provider_thread_id de Apollo = id del hilo). Sin Gmail, body null y
  // la bandeja ofrece "Conectar Gmail para leer el hilo completo".
  const { data: outRow } = await db.from("inbox_messages").select("contact_ref, sent_at, provider_conversation_id")
    .eq("provider", "apollo").eq("provider_message_id", String(ev.provider_message_id)).eq("direction", "out").maybeSingle();
  const threadId = msg?.provider_thread_id ? String(msg.provider_thread_id) : (outRow?.provider_conversation_id ?? null);
  const contactEmail = outRow?.contact_ref ?? null;
  const fromGmail = preloaded ?? await gmailReply(ctx, en.user_id, threadId, contactEmail, outRow?.sent_at ?? null);
  await db.from("inbox_messages").upsert({
    user_id: en.user_id, member_id: en.member_id, channel: "email", provider: "apollo", direction: "in",
    contact_ref: contactEmail, body: fromGmail ? fromGmail.body : null,
    provider_message_id: `reply:${ev.provider_message_id}`, provider_conversation_id: threadId,
    status: "delivered", sent_at: fromGmail?.at ?? ctx.now.toISOString(),
    campaign_id: en.campaign_id, enrollment_id: en.id,
    payload: { emailer_message_id: ev.provider_message_id, apollo_status: msg?.status ?? null, reply_class: msg?.reply_class ?? null, subject: fromGmail?.subject ?? null, body_source: fromGmail ? "gmail" : null },
  }, { onConflict: "provider,provider_message_id", ignoreDuplicates: true });
  // «No me escribas» en la respuesta = baja: se registra en la lista de
  // supresión (todos sus datos, todos los canales) con el texto como prueba.
  // Sin Gmail no hay texto: Apollo solo avisa que respondió.
  if (fromGmail?.body && suppression.isOptOutText(fromGmail.body)) {
    await markEmailOptOut(ctx, en, "reply", { text: fromGmail.body, provider_message_id: ev.provider_message_id, campaign_id: en.campaign_id, subject: fromGmail.subject ?? null });
    return;
  }
  if (en.member_id) {
    await db.from("prospect_list_members").update({ contact_status: "respondio", status_changed_at: ctx.now.toISOString() })
      .eq("id", en.member_id).not("contact_status", "in", "(reunion_agendada,reunion_tomada,dado_de_baja)");
  }
}

/**
 * Baja por email (respuesta «no me escribas» o el enlace de baja que Apollo
 * pone en el correo, List-Unsubscribe): enrolamiento `unsubscribed`, CRM
 * `dado_de_baja` y la lista de supresión con la prueba.
 */
async function markEmailOptOut(ctx: Ctx, en: Json, source: "reply" | "list_unsubscribe", evidence: Json) {
  const db = ctx.db;
  const stopReason = source === "reply" ? "El lead pidió no recibir más correos." : "El lead se dio de baja con el enlace del correo.";
  await db.from("campaign_enrollments").update({
    status: "unsubscribed", stop_reason: stopReason, next_run_at: null,
    ...(en.replied_at ? {} : { replied_at: ctx.now.toISOString(), replied_channel: "email" }),
  }).eq("id", en.id).in("status", ["active", "processing", "paused", "replied", "completed"]);
  await event(ctx, en, "email", "opted_out", { provider_message_id: evidence.provider_message_id ?? null, detail: stopReason, step_position: evidence.step_position, node_id: evidence.node_id });
  const { data: member } = en.member_id
    ? await db.from("prospect_list_members").select("id, email, phone, linkedin_url, contact_status").eq("id", en.member_id).maybeSingle()
    : { data: null };
  await suppression.recordOptOut(db, { userId: en.user_id, member, source, channel: "email", evidence, at: ctx.now.toISOString() });
  if (member && member.contact_status !== "dado_de_baja") {
    await db.from("prospect_list_members").update({ contact_status: "dado_de_baja", status_changed_at: ctx.now.toISOString() }).eq("id", member.id);
  }
}

/** `userId` + `force` = «Sincronizar todo» de la Bandeja: solo ese usuario y sin esperar los 15 min. */
type SyncOpts = { userId?: string; force?: boolean };

/** Respuesta del lead a un email de campaña leída del Gmail conectado, o null (sin Gmail, sin respuesta o con error). */
async function gmailInboundFor(ctx: Ctx, ev: Json): Promise<{ body: string; subject: string; at: string | null } | null> {
  const { data: outRow } = await ctx.db.from("inbox_messages").select("contact_ref, sent_at")
    .eq("provider", "apollo").eq("provider_message_id", String(ev.provider_message_id)).eq("direction", "out").maybeSingle();
  if (!outRow?.contact_ref) return null;
  return await gmailReply(ctx, ev.user_id, null, outRow.contact_ref, outRow.sent_at ?? ev.created_at ?? null);
}

/**
 * Rellena el texto de las respuestas por email que quedaron sin él.
 *
 * Apollo solo avisa que el lead respondió; el texto se lee del Gmail
 * conectado en el momento de detectar la respuesta. Si el usuario conectó
 * Gmail DESPUÉS (o el refresh falló ese minuto), la fila de la Bandeja quedaba
 * para siempre en «Respuesta recibida (el texto no está disponible aquí)»,
 * porque el envío ya estaba `apollo_done` y nadie volvía a buscarla
 * (2026-11-17). Aquí se reintenta, solo para usuarios con Gmail conectado,
 * cada 30 min por fila durante 30 días (o al instante con «Sincronizar todo»).
 */
async function backfillEmailReplyBodies(ctx: Ctx, opts: SyncOpts = {}): Promise<number> {
  const db = ctx.db;
  if (!gmail.googleCredentials()) return 0;
  let accQ = db.from("gmail_accounts").select("user_id").eq("status", "connected");
  if (opts.userId) accQ = accQ.eq("user_id", opts.userId);
  const { data: accts } = await accQ.limit(200);
  const userIds = (accts ?? []).map((a: Json) => String(a.user_id));
  if (!userIds.length) return 0;
  const since = new Date(ctx.now.getTime() - EMAIL_BACKFILL_WINDOW_MS).toISOString();
  const checkedBefore = new Date(ctx.now.getTime() - EMAIL_BACKFILL_EVERY_MS).toISOString();
  let q = db.from("inbox_messages")
    .select("id, user_id, member_id, enrollment_id, campaign_id, contact_ref, provider_conversation_id, sent_at, created_at, payload")
    .eq("provider", "apollo").eq("channel", "email").eq("direction", "in")
    .is("body", null)
    .in("user_id", userIds)
    .gte("created_at", since);
  if (!opts.force) q = q.or(`payload->>gmail_checked_at.is.null,payload->>gmail_checked_at.lt.${checkedBefore}`);
  const { data: rows } = await q.order("created_at", { ascending: false }).limit(opts.force ? 60 : 25);
  let filled = 0;
  for (const row of (rows ?? []) as Json[]) {
    const pl: Json = row.payload ?? {};
    // Envío original: da el email del lead y desde cuándo buscar.
    let contactEmail: string | null = row.contact_ref ?? null;
    let sentAt: string | null = null;
    let threadId: string | null = row.provider_conversation_id ?? null;
    if (pl.emailer_message_id) {
      const { data: outRow } = await db.from("inbox_messages").select("contact_ref, sent_at, provider_conversation_id")
        .eq("provider", "apollo").eq("provider_message_id", String(pl.emailer_message_id)).eq("direction", "out").maybeSingle();
      if (outRow) {
        contactEmail = contactEmail ?? outRow.contact_ref ?? null;
        sentAt = outRow.sent_at ?? null;
        threadId = threadId ?? outRow.provider_conversation_id ?? null;
      }
    }
    if (!contactEmail && row.member_id) {
      const { data: mem } = await db.from("prospect_list_members").select("email").eq("id", row.member_id).maybeSingle();
      contactEmail = mem?.email ?? null;
    }
    let found = await gmailReply(ctx, row.user_id, threadId, contactEmail, sentAt);
    // El id de hilo de Apollo no siempre es el de Gmail: se prueba por remitente.
    if (!found && threadId && contactEmail) found = await gmailReply(ctx, row.user_id, null, contactEmail, sentAt);
    if (!found) {
      await db.from("inbox_messages").update({ payload: { ...pl, gmail_checked_at: ctx.now.toISOString() } }).eq("id", row.id);
      continue;
    }
    await db.from("inbox_messages").update({
      body: found.body,
      ...(found.at ? { sent_at: found.at } : {}),
      payload: { ...pl, subject: found.subject ?? pl.subject ?? null, body_source: "gmail", gmail_checked_at: ctx.now.toISOString() },
    }).eq("id", row.id);
    filled++;
    // Con el texto a la vista, «no me escribas» = baja, como al detectarla.
    if (found.body && suppression.isOptOutText(found.body) && row.enrollment_id) {
      const { data: en } = await db.from("campaign_enrollments").select("*").eq("id", row.enrollment_id).maybeSingle();
      if (en && en.status !== "unsubscribed") {
        await markEmailOptOut(ctx, en, "reply", { text: found.body, provider_message_id: pl.emailer_message_id ?? null, campaign_id: row.campaign_id, subject: found.subject ?? null });
      }
    }
  }
  return filled;
}

async function syncApolloEmail(ctx: Ctx, opts: SyncOpts = {}): Promise<number> {
  const db = ctx.db;
  const since = new Date(ctx.now.getTime() - EMAIL_SYNC_WINDOW_MS).toISOString();
  const checkedBefore = new Date(ctx.now.getTime() - EMAIL_SYNC_EVERY_MS).toISOString();
  let q = db
    .from("campaign_events")
    .select("id, enrollment_id, campaign_id, member_id, user_id, step_position, node_id, provider_message_id, payload, created_at")
    .eq("channel", "email").eq("type", "sent")
    .gte("created_at", since)
    .not("provider_message_id", "is", null)
    // Los envíos por buzones propios no son de Apollo: los sigue mailbox-sync.
    .is("payload->>provider", null)
    .is("payload->>apollo_done", null);
  if (opts.userId) q = q.eq("user_id", opts.userId);
  if (!opts.force) q = q.or(`payload->>apollo_checked_at.is.null,payload->>apollo_checked_at.lt.${checkedBefore}`);
  const { data: evs } = await q
    .order("created_at", { ascending: true })
    .limit(opts.force ? EMAIL_SYNC_BATCH * 4 : EMAIL_SYNC_BATCH);
  const all: Json[] = evs ?? [];
  if (!all.length) return 0;
  let touched = 0;
  // Cada usuario consulta con SU credencial (OAuth propio o plataforma).
  const byUser = new Map<string, Json[]>();
  for (const ev of all) { const k = String(ev.user_id); if (!byUser.has(k)) byUser.set(k, []); byUser.get(k)!.push(ev); }
  for (const [userId, list] of byUser) {
  const auth = await apolloFor(ctx, userId);
  if (!auth) {
    for (const ev of list) await db.from("campaign_events").update({ payload: { ...(ev.payload ?? {}), apollo_checked_at: ctx.now.toISOString(), apollo_error: "sin credencial de Apollo" } }).eq("id", ev.id);
    continue;
  }
  for (let i = 0; i < list.length; i += 10) {
    const chunk = list.slice(i, i + 10);
    const ids = chunk.map((e) => String(e.provider_message_id));
    let messages: Json[] = [];
    let respKeys: string[] = [];   // diagnóstico: qué claves trae la respuesta de Apollo
    try {
      const r = await apollo(auth, "/emailer_messages/search", { ids, emailer_message_ids: ids, per_page: 10 });
      messages = Array.isArray(r?.emailer_messages) ? r.emailer_messages : [];
      respKeys = r && typeof r === "object" ? Object.keys(r).slice(0, 8) : [];
    } catch (e) {
      console.warn("[campaign-run] apollo email sync:", (e as Error).message);
      // Se marca como revisado igual: si el endpoint no está en el plan, no
      // se insiste cada minuto.
      for (const ev of chunk) await db.from("campaign_events").update({ payload: { ...(ev.payload ?? {}), apollo_checked_at: ctx.now.toISOString(), apollo_error: String((e as Error).message).slice(0, 120) } }).eq("id", ev.id);
      continue;
    }
    const byId = new Map<string, Json>();
    for (const m of messages) if (m?.id) byId.set(String(m.id), m);
    for (const ev of chunk) {
      const m = byId.get(String(ev.provider_message_id));
      const payload: Json = { ...(ev.payload ?? {}), apollo_checked_at: ctx.now.toISOString() };
      // Diagnóstico (2026-10-08): ¿Apollo devolvió el mensaje por id? Si no,
      // la detección de respuestas por Apollo no puede funcionar para este
      // envío. Se sobrescribe en cada revisión; no afecta a nada más.
      payload.apollo_found = !!m;
      payload.apollo_diag = { asked: ids.length, returned: messages.length, resp_keys: respKeys, replied: m ? !!m.replied : null, status: m?.status ?? null };
      if (!m) {
        console.warn("[campaign-run] apollo no devolvió el emailer_message", ev.provider_message_id, "devueltos:", messages.length);
        // Apollo no lista los emails individuales por id: la respuesta se busca
        // directamente en el Gmail conectado (si lo hay).
        const found = await gmailInboundFor(ctx, ev);
        if (found) {
          payload.apollo_done = true;
          payload.reply_source = "gmail";
          await handleEmailReply(ctx, ev, null, found);
          touched++;
        }
      }
      if (m) {
        payload.apollo_status = m.status ?? null;
        const opened = !!m.opened || Number(m.num_opens ?? 0) > 0;
        if (opened && !payload.apollo_opened) {
          payload.apollo_opened = true;
          await db.from("campaign_events").insert({
            enrollment_id: ev.enrollment_id, campaign_id: ev.campaign_id, member_id: ev.member_id, user_id: ev.user_id,
            channel: "email", type: "opened", step_position: ev.step_position, node_id: ev.node_id,
            provider_message_id: ev.provider_message_id, detail: m.last_opened_at ? `Abierto (${String(m.last_opened_at).slice(0, 16)})` : "Abierto",
            payload: { num_opens: m.num_opens ?? null, last_opened_at: m.last_opened_at ?? null },
          });
          await db.from("inbox_messages").update({ status: "read" }).eq("provider", "apollo").eq("provider_message_id", ev.provider_message_id).eq("direction", "out");
          touched++;
        }
        if (m.replied) {
          payload.apollo_done = true;
          await handleEmailReply(ctx, ev, m);
          touched++;
        } else if (m.bounced || m.hard_bounced || m.spam_blocked) {
          payload.apollo_done = true;
          const why = m.hard_bounced ? "Rebote duro" : m.spam_blocked ? "Bloqueado como spam" : "Rebotó";
          await db.from("campaign_events").insert({
            enrollment_id: ev.enrollment_id, campaign_id: ev.campaign_id, member_id: ev.member_id, user_id: ev.user_id,
            channel: "email", type: "failed", step_position: ev.step_position, node_id: ev.node_id,
            provider_message_id: ev.provider_message_id, detail: why + " (Apollo).", payload: { apollo_status: m.status ?? null },
          });
          await db.from("inbox_messages").update({ status: "failed", error_detail: why }).eq("provider", "apollo").eq("provider_message_id", ev.provider_message_id).eq("direction", "out");
          touched++;
        } else if (m.unsubscribe) {
          payload.apollo_done = true;
          const { data: enRow } = await db.from("campaign_enrollments").select("*").eq("id", ev.enrollment_id).maybeSingle();
          if (enRow) {
            await markEmailOptOut(ctx, enRow, "list_unsubscribe", {
              provider_message_id: ev.provider_message_id, campaign_id: ev.campaign_id, step_position: ev.step_position, node_id: ev.node_id,
              apollo_status: m.status ?? null, text: "Baja con el enlace del correo (Apollo).",
            });
          }
          touched++;
        }
      }
      await db.from("campaign_events").update({ payload }).eq("id", ev.id);
    }
  }
  }
  return touched;
}

// ── Entrada ─────────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  if (token !== serviceKey && jwtRole(token) !== "service_role") {
    return json({ error: "Unauthorized" }, 401);
  }

  const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey, { auth: { persistSession: false } });
  const now = new Date();
  const ctx: Ctx = { db, now, watiByUser: new Map(), dripifyByUser: new Map(), dripifyCampaignsByUser: new Map(), unipileByUser: new Map(), liCounts: new Map(), apolloByUser: new Map(), gmailByUser: new Map(), emailSettingsByUser: new Map(), sentToday: new Map(), watiProbed: new Set(), templateProbed: new Set(), campaignCache: new Map(), agendaByUser: new Map() };

  // «Sincronizar todo» de la Bandeja (la llama inbox-send con la service role):
  // solo email (Apollo) y LinkedIn (Dripify) de ESE usuario, sin esperar el
  // intervalo. No toca los envíos vencidos ni a los demás usuarios.
  const reqBody = await req.json().catch(() => null);
  const syncUser = typeof reqBody?.sync_user === "string" && /^[0-9a-f-]{36}$/i.test(reqBody.sync_user) ? reqBody.sync_user : null;
  if (syncUser) {
    const opts: SyncOpts = { userId: syncUser, force: true };
    let linkedin = 0, email = 0;
    const errors: Record<string, string> = {};
    try { linkedin = await syncDripify(ctx, opts); } catch (e) { errors.linkedin = String((e as Error)?.message ?? e).slice(0, 200); console.error("[campaign-run] dripify sync (manual):", e); }
    try { linkedin += await syncUnipileRelations(ctx, opts); } catch (e) { errors.linkedin = String((e as Error)?.message ?? e).slice(0, 200); console.error("[campaign-run] unipile sync (manual):", e); }
    try { email = await syncApolloEmail(ctx, opts); } catch (e) { errors.email = String((e as Error)?.message ?? e).slice(0, 200); console.error("[campaign-run] apollo email sync (manual):", e); }
    try { email += await backfillEmailReplyBodies(ctx, opts); } catch (e) { errors.email = String((e as Error)?.message ?? e).slice(0, 200); console.error("[campaign-run] email reply backfill (manual):", e); }
    return json({ ok: true, linkedin, email, errors });
  }

  // 1. Recuperar lo que un run caído dejó a medias.
  await db.from("campaign_enrollments")
    .update({ status: "active", processing_since: null })
    .eq("status", "processing")
    .lt("processing_since", new Date(now.getTime() - STALE_PROCESSING_MS).toISOString());

  // 2. Vencidos.
  // Solo de campañas activas. Un enrolamiento `active` de una campaña pausada
  // (o en borrador) no avanza su next_run_at (runOne lo suelta tal cual), así
  // que sin este filtro los más viejos ocupaban el lote entero de cada corrida
  // y los de las campañas activas quedaban "Activo" sin enviar nada durante
  // semanas (2026-11-25: 91 leads clavados desde el 17-nov).
  const { data: dueRows, error: dueErr } = await db
    .from("campaign_enrollments")
    .select("*, campaigns!inner(status)")
    .eq("status", "active")
    .eq("campaigns.status", "active")
    .lte("next_run_at", now.toISOString())
    .order("next_run_at", { ascending: true })
    .limit(BATCH);
  if (dueErr) return json({ error: dueErr.message }, 500);
  const due = ((dueRows ?? []) as Json[]).map(({ campaigns: _c, ...en }) => en);

  let processed = 0;
  const loopStarted = Date.now();
  for (const en of (due ?? []) as Json[]) {
    // El Edge Runtime mata el isolate a ~150 s: lo que no entre ahora sale en
    // la corrida siguiente (cada minuto) en vez de quedar en `processing`.
    if (Date.now() - loopStarted > 100_000) { console.warn("[campaign-run] presupuesto de tiempo agotado; el resto espera a la próxima corrida"); break; }
    const { data: claimed } = await db
      .from("campaign_enrollments")
      .update({ status: "processing", processing_since: now.toISOString() })
      .eq("id", en.id)
      .eq("status", "active")
      .select("id");
    if (!claimed || !claimed.length) continue;
    processed++;
    try {
      await runOne(ctx, en);
    } catch (e) {
      console.error("[campaign-run] unhandled", en.id, e);
      await finish(ctx, en, { status: "error", error_detail: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  }
  let prepared = 0;
  try { prepared = await preparePending(ctx); } catch (e) { console.error("[campaign-run] prepare:", e); }
  let synced = 0;
  try { synced = await syncDripify(ctx); } catch (e) { console.error("[campaign-run] dripify sync:", e); }
  try { synced += await syncUnipileRelations(ctx); } catch (e) { console.error("[campaign-run] unipile sync:", e); }
  let emailSynced = 0;
  try { emailSynced = await syncApolloEmail(ctx); } catch (e) { console.error("[campaign-run] apollo email sync:", e); }
  try { emailSynced += await backfillEmailReplyBodies(ctx); } catch (e) { console.error("[campaign-run] email reply backfill:", e); }
  let receipts = 0;
  try { receipts = await reconcileReceiptsAll(ctx, loopStarted + 110_000); } catch (e) { console.error("[campaign-run] wati receipts:", e); }
  let metaChecked = 0;
  try { metaChecked = await refreshMetaAll(ctx, loopStarted + 120_000); } catch (e) { console.error("[campaign-run] meta quality:", e); }
  let templatesRefreshed = 0;
  try { templatesRefreshed = await refreshWatiTemplatesAll(ctx, loopStarted + 125_000); } catch (e) { console.error("[campaign-run] wati templates:", e); }
  let watiSynced = 0;
  // Lo que quede del presupuesto (~150 s del Edge Runtime) para el historial de WATI.
  try { watiSynced = await syncWatiHistoryAll(ctx, loopStarted + 130_000); } catch (e) { console.error("[campaign-run] wati history sync:", e); }
  return json({ ok: true, due: due?.length ?? 0, processed, prepared, dripify_synced: synced, email_synced: emailSynced, wati_receipts: receipts, templates_refreshed: templatesRefreshed, wati_history_synced: watiSynced, meta_checked: metaChecked });
});

// ── Recibos de WhatsApp ─────────────────────────────────────────────────────
// WATI no siempre llama al webhook: el 2026-10-06 62 plantillas fallaron
// (#132001) y 10 se entregaron sin un solo callback, y la bandeja las mostró
// "enviadas" para siempre. Cada corrida pregunta a WATI por los envíos de
// campaña que siguen sin estado final (_shared/wati-receipts.ts).

async function reconcileReceiptsAll(ctx: Ctx, deadline: number): Promise<number> {
  const { data: accounts } = await ctx.db.from("channel_accounts").select("id, user_id, status, secret, config").eq("provider", "wati").eq("status", "connected");
  let changed = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    if (Date.now() > deadline - 5_000) break;
    changed += await reconcileWatiReceipts(ctx.db, acc, Math.min(deadline, Date.now() + 20_000));
  }
  return changed;
}

// ── WhatsApp directo con Meta: calidad del número y catálogo ────────────────
// Meta avisa por webhook (phone_number_quality_update, cambios de plantilla),
// pero un aviso perdido no puede dejar al usuario sin la alarma de calidad:
// cada hora se relee el número (calidad, tope, estado) y cada 6 h el catálogo.
// _shared/whatsapp.ts#syncMetaAccount escribe solo esas claves.

const META_PHONE_CHECK_MS = 60 * 60 * 1000;
// Con los envíos retenidos por el nombre visible (131037) se relee cada 10 min:
// la aprobación de Meta suelta el bloqueo (syncMetaAccount) aunque el webhook
// phone_number_name_update no llegue.
const META_PHONE_BLOCKED_CHECK_MS = 10 * 60 * 1000;
const META_TEMPLATES_CHECK_MS = 6 * 60 * 60 * 1000;
// Con plantillas en revisión se relee cada pocos minutos: así el «Aprobada» de
// Meta aparece solo, sin pulsar «Sincronizar» en Canales.
const TEMPLATES_PENDING_CHECK_MS = 3 * 60 * 1000;

async function refreshMetaAll(ctx: Ctx, deadline: number): Promise<number> {
  const { data: accounts } = await ctx.db.from("channel_accounts").select("id, user_id, provider, status, secret, config").eq("provider", "meta").eq("status", "connected");
  let n = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    if (Date.now() > deadline - 5_000) break;
    const at = acc.config?.meta_sync ?? {};
    const phoneEvery = acc.config?.send_block?.code ? META_PHONE_BLOCKED_CHECK_MS : META_PHONE_CHECK_MS;
    const phone = ctx.now.getTime() - (Date.parse(at.phone_at ?? "") || 0) >= phoneEvery;
    const every = wati.hasPendingTemplates(acc.config?.templates?.all) ? TEMPLATES_PENDING_CHECK_MS : META_TEMPLATES_CHECK_MS;
    const templates = ctx.now.getTime() - (Date.parse(at.templates_at ?? "") || 0) >= every;
    if (!phone && !templates) continue;
    await patchChannelConfig(ctx.db, acc.id, {
      meta_sync: { ...at, ...(phone ? { phone_at: ctx.now.toISOString() } : {}), ...(templates ? { templates_at: ctx.now.toISOString() } : {}) },
    });
    try {
      await whatsapp.syncMetaAccount(ctx.db, acc, { phone, templates });
      n++;
    } catch (e) {
      console.error("[campaign-run] meta sync", acc.id, (e as Error)?.message ?? e);
    }
  }
  return n;
}

// ── Catálogo de plantillas de WATI ──────────────────────────────────────────
// Meta aprueba en minutos u horas y WATI no avisa: cada 3 min si hay alguna en
// revisión, cada 6 h si no. Solo el catálogo (config.templates), con
// patchChannelConfig; el resto de la sincronización (números, webhook) sigue
// siendo del botón «Sincronizar».

async function refreshWatiTemplatesAll(ctx: Ctx, deadline: number): Promise<number> {
  const { data: accounts } = await ctx.db.from("channel_accounts").select("id, user_id, status, secret, config").eq("provider", "wati").eq("status", "connected");
  let n = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    if (Date.now() > deadline - 5_000) break;
    const prevT: Json = acc.config?.templates ?? {};
    const every = wati.hasPendingTemplates(prevT.all) ? TEMPLATES_PENDING_CHECK_MS : META_TEMPLATES_CHECK_MS;
    if (ctx.now.getTime() - (Date.parse(prevT.synced_at ?? "") || 0) < every) continue;
    try {
      const list = await wati.listTemplates({ endpoint: acc.config?.endpoint, token: acc.secret });
      await patchChannelConfig(ctx.db, acc.id, { templates: { ...prevT, all: list.map(wati.trimTemplate), catalogue_error: null, error: null, synced_at: ctx.now.toISOString() } });
      n++;
    } catch (e) {
      // Se sella igual para no reintentar en cada pasada; el botón muestra el error.
      await patchChannelConfig(ctx.db, acc.id, { templates: { ...prevT, synced_at: ctx.now.toISOString() } });
      console.error("[campaign-run] wati templates", acc.id, (e as Error)?.message ?? e);
    }
  }
  return n;
}

// ── Historial de WATI ───────────────────────────────────────────────────────
// Red de seguridad del webhook: cada WATI_HISTORY_SYNC_MS por cuenta se lee el
// historial de las conversaciones recientes y se guarda lo que falte (lo
// escrito en la UI de WATI, entrantes que el webhook no entregó).
// _shared/wati-history.ts. Se sella antes de empezar: un pase que se corta
// no se repite en la corrida siguiente, sigue al cabo del intervalo.

async function syncWatiHistoryAll(ctx: Ctx, deadline: number): Promise<number> {
  const db = ctx.db;
  const { data: accounts } = await db.from("channel_accounts").select("id, user_id, status, secret, config").eq("provider", "wati").eq("status", "connected");
  let inserted = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    if (Date.now() > deadline - 10_000) break;
    const last = acc.config?.history_sync?.at ? Date.parse(acc.config.history_sync.at) : 0;
    if (ctx.now.getTime() - last < watiHistory.WATI_HISTORY_SYNC_MS) continue;
    const startedAt = new Date().toISOString();
    await patchChannelConfig(db, acc.id, { history_sync: { ...(acc.config?.history_sync ?? {}), at: startedAt } });
    const started = Date.now();
    const r = await watiHistory.syncWatiHistory(db, acc, Math.min(deadline, started + 45_000), Number(acc.config?.history_sync?.next) || 0);
    inserted += r.inserted;
    await patchChannelConfig(db, acc.id, { history_sync: { ...r, at: startedAt, ms: Date.now() - started, by: "cron" } });
  }
  return inserted;
}

// ── Sincronización con Dripify ──────────────────────────────────────────────
// Dripify no avisa por API cuando manda la conexión o el lead la acepta:
// solo se puede leer. Cada 15 minutos por cuenta se listan los leads de cada
// campaña de Dripify en uso y se comparan con nuestros enrolamientos por la
// URL de LinkedIn. Presupuesto: 1 request por página de 100 leads, muy por
// debajo de los 5 000/día de la key.

const DRIPIFY_SYNC_MS = 15 * 60 * 1000;

async function syncDripify(ctx: Ctx, opts: SyncOpts = {}): Promise<number> {
  const db = ctx.db;
  let aq = db.from("channel_accounts").select("*").eq("provider", "dripify").eq("status", "connected");
  if (opts.userId) aq = aq.eq("user_id", opts.userId);
  const { data: accounts } = await aq;
  let touched = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    const last = acc.config?.dripify_synced_at ? new Date(acc.config.dripify_synced_at).getTime() : 0;
    if (!opts.force && ctx.now.getTime() - last < DRIPIFY_SYNC_MS) continue;
    // Enrolamientos de este usuario que Dripify aún puede mover.
    const { data: ens } = await db
      .from("campaign_enrollments")
      .select("id, campaign_id, member_id, user_id, status, next_position, next_node_id, replied_at, linkedin_connected_at, provider_refs")
      .eq("user_id", acc.user_id)
      .in("status", ["active", "paused", "processing"])
      .not("provider_refs->>dripify_campaign_id", "is", null);
    const list: Json[] = ens ?? [];
    // Un lead pasa por VARIAS campañas de Dripify (la de conexión y la de
    // cada mensaje): se consultan todas aquellas a las que se subió.
    const byCampaign = new Map<number, Json[]>();
    for (const en of list) {
      const ids = Object.keys(en.provider_refs?.dripify_uploads ?? {}).map(Number).filter(Boolean);
      if (!ids.length) {
        const cid = Number(en.provider_refs?.dripify_campaign_id);
        if (cid) ids.push(cid);
      }
      for (const cid of ids) {
        if (!byCampaign.has(cid)) byCampaign.set(cid, []);
        byCampaign.get(cid)!.push(en);
      }
    }
    for (const [cid, group] of byCampaign) {
      let leads: dripify.DripifyLead[] = [];
      try { leads = await dripify.listCampaignLeads(acc.secret, cid); } catch (e) { console.warn("[campaign-run] dripify leads", cid, dripify.humanError(e)); continue; }
      const bySlug = new Map<string, dripify.DripifyLead>();
      for (const l of leads) { const k = dripify.linkedinSlug(l.linkedinProfileUrl) || l.publicId.toLowerCase(); if (k) bySlug.set(k, l); }
      for (const en of group) {
        const slug = dripify.linkedinSlug(en.provider_refs?.dripify_linkedin_url);
        const lead = slug ? bySlug.get(slug) : undefined;
        if (!lead) continue;
        const signal = dripify.classifyEvent(lead.lastAction?.type);
        // El cursor es por campaña: con uno solo, la campaña de mensajes y la
        // de conexión se pisarían la última acción y se perderían eventos.
        const seenBy: Json = { ...(en.provider_refs?.dripify_last_action_by ?? {}) };
        const seen = String(seenBy[String(cid)] ?? (Number(en.provider_refs?.dripify_campaign_id) === cid ? en.provider_refs?.dripify_last_action ?? "" : ""));
        const current = `${lead.lastAction?.type ?? ""}@${lead.lastAction?.at ?? ""}`;
        if (current === seen) continue;
        seenBy[String(cid)] = current;
        const refs = { ...(en.provider_refs ?? {}), dripify_lead_id: lead.id, dripify_last_action: current, dripify_last_action_by: seenBy };
        const patch: Json = { provider_refs: refs };
        // Lo que salió de la cuenta de LinkedIn también se ve en la bandeja
        // (Dripify no entrega el texto por API: la fila lleva qué salió y cuándo;
        // el texto llega con el webhook de campaña si está configurado).
        // Los eventos de Dripify se atribuyen al paso de LinkedIn que subió al
        // lead (no a en.next_node_id, que es el paso siguiente): sin esto los
        // contadores por paso de LinkedIn quedaban siempre en cero.
        const { data: liOrigin } = await db.from("campaign_events")
          .select("node_id, step_position")
          .eq("enrollment_id", en.id).eq("channel", "linkedin").in("type", ["queued", "connection_sent", "sent"]).not("node_id", "is", null)
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        const liNode = { node_id: liOrigin?.node_id ?? en.next_node_id ?? null, step_position: liOrigin?.step_position ?? en.next_position };
        if (signal === "connection_sent" || signal === "message_sent") {
          const at = lead.lastAction?.at && !Number.isNaN(Date.parse(lead.lastAction.at)) ? new Date(lead.lastAction.at).toISOString() : ctx.now.toISOString();
          await db.from("inbox_messages").upsert({
            user_id: en.user_id, member_id: en.member_id, channel: "linkedin", provider: "dripify", direction: "out",
            contact_ref: en.provider_refs?.dripify_linkedin_url ?? null, body: null,
            provider_message_id: `act:${lead.id}:${lead.lastAction?.type ?? signal}:${at}`,
            provider_conversation_id: slug || null, status: "sent", sent_at: at,
            campaign_id: en.campaign_id, enrollment_id: en.id,
            payload: { source: "dripify_sync", event: lead.lastAction?.type ?? null, kind: signal, dripify_campaign_id: cid, dripify_campaign_name: en.provider_refs?.dripify_campaign_name ?? null },
          }, { onConflict: "provider,provider_message_id", ignoreDuplicates: true });
        }
        if (signal === "connection_sent") {
          await event(ctx, en, "linkedin", "connection_sent", { detail: lead.lastAction?.type, ...liNode });
          await db.from("prospect_list_members").update({ contact_status: "conexion_enviada", status_changed_at: ctx.now.toISOString() })
            .eq("id", en.member_id).in("contact_status", ["no_contactado", "en_campana", "saludo_enviado"]);
        } else if (signal === "connection_accepted") {
          if (!en.linkedin_connected_at) patch.linkedin_connected_at = ctx.now.toISOString();
          await event(ctx, en, "linkedin", "connection_accepted", { detail: lead.lastAction?.type, ...liNode });
          await db.from("prospect_list_members").update({ contact_status: "conexion_aceptada", status_changed_at: ctx.now.toISOString() })
            .eq("id", en.member_id).in("contact_status", ["no_contactado", "en_campana", "saludo_enviado", "conexion_enviada"]);
        } else if (signal === "message_sent") {
          await event(ctx, en, "linkedin", "sent", { detail: lead.lastAction?.type, ...liNode });
        } else if (signal === "replied") {
          if (["active", "processing", "paused"].includes(en.status)) {
            patch.status = "replied";
            patch.stop_reason = "Respondió por LinkedIn (Dripify).";
          }
          if (!en.replied_at) { patch.replied_at = ctx.now.toISOString(); patch.replied_channel = "linkedin"; }
          await event(ctx, en, "linkedin", "replied", { detail: lead.lastAction?.type, ...liNode });
          await db.from("prospect_list_members").update({ contact_status: "respondio", status_changed_at: ctx.now.toISOString() })
            .eq("id", en.member_id).not("contact_status", "in", "(reunion_agendada,reunion_tomada,dado_de_baja)");
        } else if (signal === "failed") {
          await event(ctx, en, "linkedin", "failed", { detail: lead.lastAction?.type, ...liNode });
        }
        await db.from("campaign_enrollments").update(patch).eq("id", en.id);
        // El mismo enrolamiento puede aparecer en otra campaña de Dripify en
        // este mismo pase: que vea lo que se acaba de escribir.
        Object.assign(en, patch);
        touched++;
      }
    }
    await db.from("channel_accounts").update({ config: { ...(acc.config ?? {}), dripify_synced_at: ctx.now.toISOString() } }).eq("id", acc.id);
  }
  return touched;
}

// ── LinkedIn nativo: aceptaciones (respaldo del webhook new_relation) ───────
// Unipile avisa las relaciones nuevas por webhook, pero con retraso y sin
// garantía. Cada 15 min por cuenta se leen los contactos más recientes y se
// cruzan con los enrolamientos a los que se invitó y siguen sin conexión.

async function syncUnipileRelations(ctx: Ctx, opts: SyncOpts = {}): Promise<number> {
  const env = unipile.unipileEnv();
  if (!env) return 0;
  const db = ctx.db;
  let aq = db.from("channel_accounts").select("id, user_id, secret, config").eq("provider", "unipile").eq("status", "connected");
  if (opts.userId) aq = aq.eq("user_id", opts.userId);
  const { data: accounts } = await aq;
  let touched = 0;
  for (const acc of (accounts ?? []) as Json[]) {
    const last = acc.config?.relations_synced_at ? Date.parse(acc.config.relations_synced_at) : 0;
    if (!opts.force && ctx.now.getTime() - last < UNIPILE_SYNC_MS) continue;
    await patchChannelConfig(db, acc.id, { relations_synced_at: ctx.now.toISOString() });
    const { data: allEns } = await db.from("campaign_enrollments")
      .select("id, campaign_id, member_id, user_id, next_position, next_node_id, provider_refs, linkedin_connected_at")
      .eq("user_id", acc.user_id).is("linkedin_connected_at", null)
      .in("status", ["active", "paused", "processing"])
      .not("provider_refs->>unipile_provider_id", "is", null)
      .limit(500);
    // Solo los leads que contactó ESTA cuenta (un usuario puede tener varias).
    const userRows = await unipileAccounts(ctx, acc.user_id);
    const ens = ((allEns ?? []) as Json[]).filter((en) => liAccounts.belongsTo(en.provider_refs?.unipile_account_id, acc, userRows));
    if (!ens.length) continue;
    let relations: unipile.Relation[] = [];
    try { relations = await unipile.listRelations(env, acc.secret); } catch (e) { console.warn("[campaign-run] unipile relations", acc.user_id, unipile.humanError(e)); continue; }
    const ids = new Set(relations.map((r) => r.providerId).filter(Boolean));
    const slugs = new Set(relations.map((r) => r.publicIdentifier.toLowerCase()).filter(Boolean));
    for (const en of ens as Json[]) {
      const pid = String(en.provider_refs?.unipile_provider_id ?? "");
      const slug = dripify.linkedinSlug(en.provider_refs?.unipile_linkedin_url);
      if (!ids.has(pid) && !(slug && slugs.has(slug))) continue;
      await db.from("campaign_enrollments").update({ linkedin_connected_at: ctx.now.toISOString() }).eq("id", en.id);
      // Su mensaje de LinkedIn esperaba esta aceptación: sale en la próxima corrida.
      await db.from("campaign_enrollments").update({ next_run_at: ctx.now.toISOString(), error_detail: null })
        .eq("id", en.id).eq("status", "active").eq("error_detail", liLimits.ACCEPT_WAIT_DETAIL);
      const { data: origin } = await db.from("campaign_events").select("node_id, step_position")
        .eq("enrollment_id", en.id).eq("channel", "linkedin").eq("type", "connection_sent").not("node_id", "is", null)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      await event(ctx, en, "linkedin", "connection_accepted", { detail: "Aceptó la conexión de LinkedIn.", node_id: origin?.node_id ?? en.next_node_id ?? null, step_position: origin?.step_position ?? en.next_position, payload: { via: "unipile", account_id: acc.id } });
      await db.from("prospect_list_members").update({ contact_status: "conexion_aceptada", status_changed_at: ctx.now.toISOString() })
        .eq("id", en.member_id).in("contact_status", ["no_contactado", "en_campana", "saludo_enviado", "conexion_enviada"]);
      touched++;
    }
  }
  return touched;
}
