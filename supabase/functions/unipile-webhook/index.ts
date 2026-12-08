/**
 * unipile-webhook — Supabase Edge Function (LinkedIn nativo, 2026-10-17)
 *
 * Endpoint público al que Unipile manda sus avisos. Los registra
 * channel-connect (`linkedin_auth_url`) una vez para toda la plataforma: los
 * webhooks de Unipile son de NUESTRA cuenta y cada aviso trae el account_id
 * del cliente, que se busca en channel_accounts (provider 'unipile',
 * secret = account_id).
 *
 *   https://<project>.supabase.co/functions/v1/unipile-webhook?key=<UNIPILE_WEBHOOK_SECRET>
 *
 * PÚBLICO — desplegar con:  supabase functions deploy unipile-webhook --no-verify-jwt
 * Auth: `?key=` o el header `Unipile-Auth` = UNIPILE_WEBHOOK_SECRET. Otra
 * clave → 401 sin tocar nada.
 *
 * Avisos:
 *  • conexión de cuenta (notify_url del link embebido): {status, account_id,
 *    name}. `name` es el estado firmado (user_id.firma): solo así se ata una
 *    cuenta de LinkedIn a un usuario. Se relee la cuenta en Unipile antes de
 *    guardarla.
 *  • message_received: la Bandeja muestra SOLO lo que pasa por Predictable
 *    (2026-12-08, pedido del dueño). Un mensaje propio nunca se guarda desde
 *    aquí: lo que envía Predictable ya lo guardaron campaign-run / inbox-send
 *    al enviarlo, y lo que el usuario escribe a mano en LinkedIn no es de
 *    Predictable. Un mensaje del lead entra solo si es un lead de campaña, de
 *    un chat que Predictable escribió o de una invitación enviada desde Listas
 *    (`fromPredictable`); las conversaciones personales del usuario se ignoran.
 *    Uno que entra detiene la cadencia, igual que con Dripify; un «no me
 *    escribas» es baja (lista de supresión, `_shared/suppression.ts`).
 *  • new_relation: el lead aceptó la invitación → linkedin_connected_at.
 *  • account_status: credenciales vencidas / checkpoint / detenida → la cuenta
 *    queda retenida (config.send_block sin fecha) hasta reconectar.
 * El lead se reconoce por el provider_id guardado al enviar
 * (provider_refs.unipile_provider_id) o, si no, por el slug de su URL.
 */

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import * as unipile from "../_shared/unipile.ts";
import * as liAccounts from "../_shared/linkedin-accounts.ts";
import { linkedinSlug } from "../_shared/dripify.ts";
import { patchChannelConfig } from "../_shared/channel-config.ts";
import * as suppression from "../_shared/suppression.ts";
import { ACCEPT_WAIT_DETAIL } from "../_shared/linkedin-limits.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

// Mismas etiquetas que la Bandeja usa para los archivos de WhatsApp.
const MEDIA_LABEL: Record<string, string> = { image: "📷 Foto", sticker: "Sticker", video: "🎬 Video", audio: "🎤 Audio", voice: "🎤 Audio", document: "📄 Documento" };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function svc(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
}

const LIVE = ["active", "processing", "paused"];
const FINAL_CRM = ["reunion_agendada", "reunion_tomada", "dado_de_baja"];

async function memberBySlug(db: SupabaseClient, userId: string, url: string): Promise<Json | null> {
  const slug = linkedinSlug(url);
  // Una URL de Unipile por provider_id (ACoAA…) no es un slug público.
  if (!slug || /^ACo/i.test(slug) || /[,()"]/.test(slug)) return null;
  const like = slug.replace(/[%_\\]/g, "\\$&");
  const { data } = await db.from("prospect_list_members")
    .select("id, name, linkedin_url, contact_status")
    .eq("user_id", userId).ilike("linkedin_url", `%${like}%`).limit(10);
  return ((data ?? []) as Json[]).find((m) => linkedinSlug(m.linkedin_url) === slug) ?? null;
}

/** Enrolamientos del lead (más reciente primero) y su miembro de lista. */
async function findLead(db: SupabaseClient, userId: string, providerId: string, url: string, chatId = ""): Promise<{ member: Json | null; ens: Json[] }> {
  const sel = "id, campaign_id, member_id, status, next_position, replied_at, linkedin_connected_at, provider_refs, created_at";
  let ens: Json[] = [];
  if (providerId) {
    const { data } = await db.from("campaign_enrollments").select(sel).eq("user_id", userId).eq("provider_refs->>unipile_provider_id", providerId).order("created_at", { ascending: false }).limit(20);
    ens = data ?? [];
  }
  if (!ens.length && chatId) {
    const { data } = await db.from("campaign_enrollments").select(sel).eq("user_id", userId).eq("provider_refs->>unipile_chat_id", chatId).order("created_at", { ascending: false }).limit(20);
    ens = data ?? [];
  }
  let member: Json | null = null;
  if (ens.length) {
    const { data } = await db.from("prospect_list_members").select("id, name, linkedin_url, contact_status").eq("id", ens[0].member_id).maybeSingle();
    member = data ?? null;
  } else {
    member = await memberBySlug(db, userId, url);
    if (member) {
      const { data } = await db.from("campaign_enrollments").select(sel).eq("user_id", userId).eq("member_id", member.id).order("created_at", { ascending: false }).limit(20);
      ens = data ?? [];
    }
  }
  return { member, ens };
}

/**
 * ¿Este chat de LinkedIn es de Predictable? Sí si el lead está en una campaña
 * del usuario, si Predictable ya escribió en el chat (campaña o Bandeja) o si
 * se le mandó la invitación desde Listas. Lo demás es una conversación
 * personal del usuario en LinkedIn y no entra a la Bandeja.
 */
async function fromPredictable(db: SupabaseClient, userId: string, chatId: string, member: Json | null, ens: Json[]): Promise<boolean> {
  if (ens.length) return true;
  const { data: sent } = await db.from("inbox_messages").select("id")
    .eq("user_id", userId).eq("provider", "unipile").eq("provider_conversation_id", chatId).eq("direction", "out")
    .or("payload->>source.is.null,payload->>source.eq.inbox").limit(1);
  if (sent?.length) return true;
  if (!member) return false;
  const { data: invite } = await db.from("campaign_events").select("id")
    .eq("user_id", userId).eq("member_id", member.id).eq("channel", "linkedin").eq("type", "connection_sent").limit(1);
  return !!invite?.length;
}

/** Evento atribuido al paso de LinkedIn que provocó la señal (contadores por paso + aprendizaje). */
async function stepEvent(db: SupabaseClient, en: Json, userId: string, memberId: string | null, type: string, detail: string, payload: Json) {
  const { data: origin } = await db.from("campaign_events")
    .select("node_id, step_position")
    .eq("enrollment_id", en.id).eq("channel", "linkedin").in("type", ["connection_sent", "sent"]).not("node_id", "is", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  await db.from("campaign_events").insert({
    enrollment_id: en.id, campaign_id: en.campaign_id, member_id: memberId, user_id: userId,
    channel: "linkedin", type, step_position: origin?.step_position ?? en.next_position, node_id: origin?.node_id ?? null,
    detail: detail.slice(0, 300) || null, payload: { source: "unipile", ...payload },
  });
}

async function setCrm(db: SupabaseClient, member: Json | null, status: string, at: string) {
  if (!member || member.contact_status === status || FINAL_CRM.includes(member.contact_status)) return;
  if (status === "conexion_aceptada" && member.contact_status === "respondio") return;
  await db.from("prospect_list_members").update({ contact_status: status, status_changed_at: at }).eq("id", member.id);
}

Deno.serve(async (req) => {
  if (req.method === "GET") return json({ ok: true });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const secret = (Deno.env.get("UNIPILE_WEBHOOK_SECRET") ?? "").trim();
  const key = new URL(req.url).searchParams.get("key") ?? req.headers.get("Unipile-Auth") ?? "";
  if (!secret || key !== secret) return json({ error: "unauthorized" }, 401);

  let payload: Json;
  try { payload = await req.json(); } catch { return json({ ignored: true, reason: "bad json" }); }
  const ev = unipile.parseWebhook(payload);
  const db = svc();
  const at = new Date().toISOString();

  try {
    if (ev.kind === "auth") {
      const userId = await unipile.verifyState(secret, ev.state);
      const env = unipile.unipileEnv();
      if (!userId || !env) return json({ ignored: true, reason: "bad state" });
      const acc = await unipile.getAccount(env, ev.accountId);
      if (acc.type.toUpperCase() !== "LINKEDIN") return json({ ignored: true, reason: "not linkedin" });
      try { await unipile.saveAccount(db, userId, acc); }
      catch (e) {
        if (!(e instanceof unipile.LinkedinAccountLimitError)) throw e;
        // Ya tiene el máximo de cuentas: esta no se guarda y se borra en el
        // proveedor para que no quede cobrándose.
        try { await unipile.deleteAccount(env, acc.id); } catch (de) { console.warn("[unipile-webhook] delete:", unipile.humanError(de)); }
        return json({ ignored: true, reason: "account limit" });
      }
      return json({ ok: true });
    }

    if (ev.kind === "other") return json({ ignored: true });
    const { data: accRows } = await db.from("channel_accounts").select("id, user_id, config, status").eq("provider", "unipile").eq("secret", ev.accountId).limit(1);
    const acc = accRows?.[0] ?? null;
    if (!acc) return json({ ignored: true, reason: "unknown account" });
    const userId = String(acc.user_id);
    // Un usuario puede tener varias cuentas de LinkedIn: cada aviso es de UNA
    // (la conexión y el chat de un lead son de la cuenta que lo contactó).
    const rows = await liAccounts.loadAccounts(db, userId);
    const mine = (en: Json) => liAccounts.belongsTo(en?.provider_refs?.unipile_account_id, acc, rows);

    if (ev.kind === "account_status") {
      const usable = unipile.accountUsable(ev.status);
      if (/^(CONNECTING|SYNC_SUCCESS)$/i.test(ev.status)) return json({ ok: true });
      if (usable) {
        // Solo se levanta el bloqueo de cuenta (sin fecha); el de un límite de
        // LinkedIn vence solo.
        const unset = acc.config?.send_block && !acc.config.send_block.until ? ["send_block"] : [];
        await patchChannelConfig(db, acc.id, { account_status: ev.status, status_checked_at: at }, unset);
        await db.from("channel_accounts").update({ status: "connected", last_error: null }).eq("id", acc.id);
      } else {
        const why = unipile.humanStatus(ev.status);
        await patchChannelConfig(db, acc.id, { account_status: ev.status, status_checked_at: at, send_block: { reason: why, code: ev.status, at } });
        await db.from("channel_accounts").update({ status: "error", last_error: why }).eq("id", acc.id);
      }
      return json({ ok: true });
    }

    if (ev.kind === "relation") {
      const { member, ens } = await findLead(db, userId, ev.providerId, ev.profileUrl || ev.publicIdentifier);
      for (const en of ens) {
        // Aceptó a OTRA cuenta del usuario: esta cadencia sigue esperando a la suya.
        if (en.linkedin_connected_at || !mine(en)) continue;
        await db.from("campaign_enrollments").update({ linkedin_connected_at: at }).eq("id", en.id);
        // Su mensaje de LinkedIn esperaba esta aceptación: sale en la próxima corrida.
        await db.from("campaign_enrollments").update({ next_run_at: at, error_detail: null })
          .eq("id", en.id).eq("status", "active").eq("error_detail", ACCEPT_WAIT_DETAIL);
        await stepEvent(db, en, userId, member?.id ?? null, "connection_accepted", `${ev.name || "El lead"} aceptó la conexión.`, { provider_id: ev.providerId, account_id: acc.id });
      }
      await setCrm(db, member, "conexion_aceptada", at);
      return json({ ok: true, matched: ens.length });
    }

    // ── Mensaje ──────────────────────────────────────────────────────────────
    if (!ev.messageId || !ev.chatId) return json({ ignored: true, reason: "no message id" });
    // Lo propio que salió de Predictable ya está en la Bandeja (lo guardó quien
    // lo envió); lo escrito a mano en LinkedIn no se muestra.
    if (ev.own) return json({ ignored: true, reason: "own message" });
    const leadProviderId = ev.senderProviderId;
    const leadUrl = ev.senderProfileUrl;
    const leadName = ev.senderName;
    const { member, ens } = await findLead(db, userId, leadProviderId, leadUrl, ev.chatId);
    if (!(await fromPredictable(db, userId, ev.chatId, member, ens))) return json({ ignored: true, reason: "not from predictable" });
    const primary: Json | null = ens.find((e) => LIVE.includes(e.status)) ?? ens[0] ?? null;

    const { data: inserted, error } = await db.from("inbox_messages").upsert({
      user_id: userId, member_id: member?.id ?? null, channel: "linkedin", provider: "unipile",
      direction: "in",
      contact_ref: member?.linkedin_url || leadUrl || leadProviderId,
      body: ev.text || (ev.attachments.length ? MEDIA_LABEL[ev.attachments[0].type] : ""), provider_message_id: ev.messageId, provider_conversation_id: ev.chatId,
      status: "delivered", sent_at: ev.at,
      campaign_id: primary?.campaign_id ?? null, enrollment_id: primary?.id ?? null,
      payload: {
        source: "unipile_webhook", predictable: true, chat_id: ev.chatId, provider_id: leadProviderId || null, account_id: acc.id,
        // Fotos, audios y archivos: el archivo se baja después (inbox-send media).
        ...(ev.attachments.length ? { type: ev.attachments[0].type, media: true, file_name: ev.attachments[0].name, attachments: ev.attachments } : {}),
        ...(member ? {} : { lead: { name: leadName || null, linkedin_url: leadUrl || null } }),
      },
    }, { onConflict: "provider,provider_message_id", ignoreDuplicates: true }).select("id");
    if (error) console.warn("[unipile-webhook] bandeja:", error.message);
    // El mismo mensaje que el motor ya guardó al enviarlo (o un aviso repetido).
    const isNew = !error && !!inserted?.length;
    if (!isNew) return json({ ok: true, new: isNew });

    // «No me escribas» por LinkedIn = baja: enrolamiento `unsubscribed`, CRM
    // `dado_de_baja` y lista de supresión (todos sus datos, todos los canales).
    const optOut = suppression.isOptOutText(ev.text);
    if (optOut) {
      const { data: full } = member
        ? await db.from("prospect_list_members").select("id, email, phone, linkedin_url").eq("id", member.id).maybeSingle()
        : { data: null };
      await suppression.recordOptOut(db, {
        userId, member: full, linkedin_url: member?.linkedin_url || leadUrl || undefined, source: "reply", channel: "linkedin", at,
        evidence: { text: ev.text, campaign_id: primary?.campaign_id ?? null, enrollment_id: primary?.id ?? null },
      });
    }

    for (const en of ens) {
      const patch: Json = {};
      if (optOut) { patch.status = "unsubscribed"; patch.stop_reason = "El lead pidió no recibir más mensajes por LinkedIn."; patch.next_run_at = null; }
      else if (LIVE.includes(en.status)) { patch.status = "replied"; patch.stop_reason = "Respondió por LinkedIn."; }
      if (!en.replied_at) { patch.replied_at = at; patch.replied_channel = "linkedin"; }
      // Si respondió, la conexión existe (o el mensaje llegó como InMail).
      // El chat es de esta cuenta: no se anota en un enrolamiento que lleva otra.
      if (mine(en)) patch.provider_refs = { ...(en.provider_refs ?? {}), unipile_chat_id: ev.chatId };
      if (Object.keys(patch).length) await db.from("campaign_enrollments").update(patch).eq("id", en.id);
      await stepEvent(db, en, userId, member?.id ?? null, optOut ? "opted_out" : "replied", ev.text, { chat_id: ev.chatId, message_id: ev.messageId, account_id: acc.id });
    }
    if (optOut) {
      if (member && member.contact_status !== "dado_de_baja") await db.from("prospect_list_members").update({ contact_status: "dado_de_baja", status_changed_at: at }).eq("id", member.id);
    } else await setCrm(db, member, "respondio", at);
    return json({ ok: true, new: true, matched: ens.length });
  } catch (e) {
    console.error("[unipile-webhook]", ev.kind, e);
    // 200 igual: Unipile reintenta los 5xx y un error nuestro no se arregla solo.
    return json({ ok: false });
  }
});
