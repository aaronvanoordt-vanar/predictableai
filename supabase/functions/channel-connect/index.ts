/**
 * channel-connect — Supabase Edge Function
 *
 * Conecta y administra las cuentas de canal del usuario (WATI para WhatsApp,
 * Dripify para LinkedIn, Apollo por OAuth para Email). Auth: Bearer <user JWT>,
 * validado con auth.getUser() — el verify_jwt de la plataforma también
 * aceptaría la anon key pública.
 *
 * POST body: { "action": "<name>", "payload": { ... } }
 *
 * Acciones:
 *  • status            {}  → { wati, meta, whatsapp, dripify, apollo: account|null,
 *                              apollo_oauth_available: boolean,
 *                              meta_signup: {app_id, config_id, graph_version}|null }
 *      `whatsapp` = la cuenta con la que se envía (Meta si está conectada, si
 *      no WATI: _shared/whatsapp.ts#pickWhatsAppAccount). `meta_signup` solo
 *      existe con META_APP_ID + META_APP_SECRET + META_ES_CONFIG_ID puestos:
 *      sin ellos la opción de Meta no aparece y todo sigue como antes.
 *  • meta_connect      {code, waba_id, phone_number_id?, business_id?, mode:
 *      "coexistence"|"new", sender?} → {account}
 *      Embedded Signup v4 (2026-10-17). Canjea el código del popup por el
 *      token de negocio (nunca llega al navegador), comprueba con debug_token
 *      que el WABA es de ese token, registra el número (solo si es nuevo: uno
 *      de coexistencia ya está registrado), suscribe la app a los webhooks del
 *      WABA y, en coexistencia, pide a Meta los contactos y el historial de la
 *      app (solo se puede dentro de las 24 h del alta). Guarda la fila
 *      provider = 'meta' y lee el catálogo y la calidad del número.
 *  • set_quality_guard {enabled} → pausar (o no) las campañas si Meta pone la
 *      calidad del número en rojo (config.quality_guard; por defecto sí).
 *  • release_send_block → «Meta ya aprobó el nombre visible»: suelta el
 *      bloqueo 131037 (con Meta directo solo si Meta lo confirma).
 *  sync_templates, create_template, delete_template, set_daily_cap y
 *  verify_webhook actúan sobre la cuenta de WhatsApp activa (Meta o WATI).
 *  • apollo_auth_url   {redirect_uri} → {url}
 *      URL de consentimiento de Apollo (opción B: cada cliente conecta SU
 *      Apollo). `state` = base64url({uid, nonce, exp}) + "." + HMAC-SHA256.
 *      Sin APOLLO_OAUTH_CLIENT_ID → 503 apollo_oauth_not_configured (la UI
 *      muestra "cuenta de la plataforma (beta)").
 *  • apollo_connect    {code, state, redirect_uri} → {apollo: account}
 *      Verifica el state (uid = usuario del JWT, no vencido), cambia el code
 *      por tokens, lee /users/api_profile y /email_accounts con el token del
 *      usuario y guarda la fila (secret = JSON de tokens; config = email,
 *      nombre, apollo_user_id, email_accounts, connected_at).
 *  • connect_wati      {endpoint, token, channel?, sender:{name, role, company}}
 *      1. Valida el token listando los canales del tenant.
 *      2. Guarda la fila en channel_accounts (service role: el cliente no
 *         tiene INSERT/UPDATE sobre esa tabla).
 *      3. Lee el catálogo de plantillas del tenant. NO crea plantillas: no
 *         hay ranuras fijas de saludo (2026-10-02). El usuario crea las que
 *         quiera (create_template) y elige una en cada paso de WhatsApp de
 *         cada campaña. La firma (sender) solo sirve para sugerir el texto.
 *      4. Registra el webhook de WATI apuntando a wati-webhook?key=<secreto>.
 *         Si la API no lo acepta, deja la URL en config.webhook para que el
 *         usuario lo agregue a mano en WATI → Webhooks.
 *  • sync_templates    {}  → relee de WATI el CATÁLOGO COMPLETO del tenant
 *                            (config.templates.all, con el estado que puso
 *                            Meta), los números (de ahí sale el WABA id que
 *                            exige el borrado) y el webhook. No recrea nada.
 *  • create_template   {name, body, category?, language?, quick_replies?,
 *      footer?, examples?} → valida el borrador, comprueba que el nombre esté
 *      libre y lo manda a revisión de Meta. Devuelve la cuenta sincronizada.
 *  • delete_template   {name, language?} → DELETE en WATI (necesita el WABA id).
 *      Meta NO libera el nombre: una borrada no se puede recrear igual.
 *  • verify_webhook    {confirmed?} → reintenta el registro y devuelve el
 *      estado. Con `confirmed: true` marca "lo pegué a mano en WATI".
 *  • connect_dripify   {api_key}  → valida contra /v1/open-api/campaigns, guarda la
 *      key y la lista de campañas, y deja en config.webhook la URL de
 *      dripify-webhook?key=<secreto> que el usuario pega en cada campaña de
 *      Dripify (Settings → Webhooks, condición "After LinkedIn reply is received").
 *  • refresh_dripify   {}  → vuelve a leer las campañas de Dripify.
 *  • set_default_email_account {email_account_id?} → buzón de Apollo desde el que
 *      salen los emails por defecto (config.default_email_account_id; vacío = el de Apollo).
 *  • linkedin_auth_url {return_url} → {url}
 *      LinkedIn nativo (Unipile, 2026-10-17): link de conexión embebido de
 *      Unipile (el usuario inicia sesión en LinkedIn en la página de Unipile,
 *      que resuelve 2FA y checkpoints). Unipile avisa a unipile-webhook con el
 *      account_id, que se guarda en la fila `unipile` (secret = account_id).
 *      Registra de paso los webhooks de la plataforma (mensajes, relaciones,
 *      estado de cuenta). Sin UNIPILE_DSN/UNIPILE_API_KEY → 503.
 *  • linkedin_refresh  {} → relee el estado de la cuenta en Unipile.
 *  • linkedin_limits   {invites_per_day?, invites_per_week?, messages_per_day?}
 *      Topes de la cuenta (solo hacia abajo de 20 / 100 / 50).
 *  • disconnect        {provider}   (wati | dripify | apollo | unipile)
 *
 * Secretos: SUPABASE_* de la plataforma; para Email por OAuth,
 * APOLLO_OAUTH_CLIENT_ID + APOLLO_OAUTH_CLIENT_SECRET (app de partner de
 * Apollo con redirect https://predictableai.vanarsi.com/apollo-callback.html).
 * WATI y Dripify no necesitan secretos: cada usuario pega su token / API key.
 */

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";
import * as wati from "../_shared/wati.ts";
import * as meta from "../_shared/meta-whatsapp.ts";
import * as whatsapp from "../_shared/whatsapp.ts";
import * as dripify from "../_shared/dripify.ts";
import * as apollo from "../_shared/apollo-auth.ts";
import { contactIdsFromOtherAccount } from "../_shared/apollo-platform.ts";
import { patchChannelConfig, saveSingleAccount } from "../_shared/channel-config.ts";
import * as unipile from "../_shared/unipile.ts";
import * as liAccounts from "../_shared/linkedin-accounts.ts";
import { LINKEDIN_LIMIT_CEILINGS, LINKEDIN_LIMITS, normalizeUserLimits } from "../_shared/linkedin-limits.ts";

/** Reconectar Apollo conserva el buzón predeterminado que el usuario eligió, si sigue existiendo. */
function keepDefaultEmailAccount(prevConfig: { default_email_account_id?: unknown } | null | undefined, accounts: apollo.ApolloEmailAccount[]): { default_email_account_id?: string } {
  const id = prevConfig?.default_email_account_id ? String(prevConfig.default_email_account_id) : "";
  return id && accounts.some((a) => a.id === id) ? { default_email_account_id: id } : {};
}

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

// Los `apollo_contact_id` guardados solo existen en la cuenta de Apollo que
// los creó. Al conectar una cuenta distinta (la primera vez, los creó la
// compartida de la plataforma) se olvidan, y el motor y la Bandeja crean el
// contacto de nuevo en la cuenta nueva la próxima vez que envían. No bloquea
// la conexión: si falla se loguea y el envío fallará como antes.
async function forgetApolloContacts(db: SupabaseClient, userId: string): Promise<void> {
  try {
    const { error: mErr } = await db.from("prospect_list_members")
      .update({ apollo_contact_id: null })
      .eq("user_id", userId)
      .not("apollo_contact_id", "is", null);
    if (mErr) throw mErr;
    // provider_refs guarda el contacto y el último mensaje de la cuenta vieja.
    for (let guard = 0; guard < 50; guard++) {
      const { data, error } = await db.from("campaign_enrollments")
        .select("id, provider_refs")
        .eq("user_id", userId)
        .not("provider_refs->>apollo_contact_id", "is", null)
        .limit(500);
      if (error) throw error;
      if (!data?.length) break;
      await Promise.all(data.map((en: Json) => {
        const { apollo_contact_id: _c, apollo_last_message_id: _m, ...rest } = en.provider_refs ?? {};
        return db.from("campaign_enrollments").update({ provider_refs: rest }).eq("id", en.id);
      }));
    }
  } catch (e) {
    console.error("[channel-connect] no se pudieron olvidar los contactos de Apollo anteriores:", (e as Error)?.message ?? e);
  }
}

function randomSecret(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function clean(s: unknown, max = 120): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// ── State firmado del OAuth de Apollo ───────────────────────────────────────
// base64url(JSON {uid, nonce, exp}) + "." + HMAC-SHA256 hex. La clave es el
// client secret de Apollo (o la service-role key si aún no existe): nunca
// sale del servidor, así que el callback no puede fabricar un state ajeno.

const STATE_TTL_MS = 15 * 60 * 1000;

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  const bin = atob(b64 + pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function stateKey(): string {
  return (Deno.env.get("APOLLO_OAUTH_CLIENT_SECRET") ?? "").trim() || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}

async function hmacHex(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signState(uid: string): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify({ uid, nonce: randomSecret(12), exp: Date.now() + STATE_TTL_MS })));
  return body + "." + await hmacHex(stateKey(), body);
}

/** true si la firma cuadra, el uid es el del JWT y no venció. */
async function verifyState(state: string, uid: string): Promise<boolean> {
  const [body, sig] = String(state ?? "").split(".");
  if (!body || !sig) return false;
  const expect = await hmacHex(stateKey(), body);
  if (expect.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return false;
  try {
    const data = JSON.parse(b64urlDecode(body));
    return data?.uid === uid && Number(data?.exp) > Date.now();
  } catch {
    return false;
  }
}

/** Fila pública (sin secretos) tal como la ve el cliente. */
function publicRow(row: Json | null) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    config: row.config ?? {},
    status: row.status,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ── Firma ───────────────────────────────────────────────────────────────────

// Quién escribe: la UI la usa para sugerir la primera plantilla ("Hola
// {{name}}, te saluda <nombre>, <cargo> de <empresa>…"). Predictable ya NO crea
// plantillas por su cuenta (2026-10-02): no hay ranuras fijas "Saludo 1 /
// Recordatorio / Último intento"; el usuario crea las que quiera y elige una
// en cada paso de WhatsApp de cada campaña.
interface Sender { name: string; role: string; company: string; }

// ── Catálogo de plantillas, webhook y borrado ───────────────────────────────

/**
 * La API de WATI SOLO permite crear webhooks: no hay GET para listarlos ni
 * DELETE para reemplazarlos (405, comprobado el 2026-09-14), y el tenant tiene
 * un tope. Por eso el estado se resuelve así, en orden:
 *
 *   1. WATI ya nos llamó con esta URL (`last_received_at`, que sella
 *      wati-webhook) → funciona, no se toca nada.
 *   2. Lo registramos nosotros y sigue siendo la misma URL → registrado. No se
 *      reintenta: un POST de más solo choca contra el tope y dejaría la fila
 *      en "sin registrar", encendiendo una alarma falsa.
 *   3. Si no, se intenta el POST. Si WATI contesta que llegó al tope, se marca
 *      `limit` y la UI le pide al usuario que la pegue en WATI → Webhooks:
 *      no hay forma programática de saber qué URL ocupa el cupo ni de liberarlo.
 */
async function ensureWebhook(
  creds: wati.WatiCreds,
  prevWebhook: Json,
  url: string,
  channel?: string,
): Promise<Json> {
  const prev = prevWebhook && prevWebhook.url === url ? prevWebhook : null;
  if (prev?.last_received_at) {
    return { ...prev, url, registered: true, verified_by: "callback", error: null, limit: false };
  }
  if (prev?.registered) return { ...prev, url };
  try {
    const r = await wati.createWebhook(creds, url, channel || undefined);
    return { url, registered: true, id: r.id, registered_at: new Date().toISOString(), error: null, limit: false };
  } catch (e) {
    return {
      ...(prev ?? {}),
      url,
      registered: false,
      manual: true,
      limit: wati.isWebhookLimitError(e),
      error: wati.humanError(e),
      checked_at: new Date().toISOString(),
    };
  }
}

function webhookUrlFor(secret: string): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/wati-webhook?key=${secret}`;
}

/**
 * Guarda en la fila el catálogo COMPLETO del tenant, los números y el estado
 * del webhook: la mitad "de WATI hacia aquí" de la sincronización. La UI
 * muestra el estado que puso Meta en TODAS las plantillas del usuario y las
 * campañas eligen de ese catálogo. Escribe con patchChannelConfig: reescribir
 * el JSONB entero desde una copia vieja borraba send_block.
 */
async function saveWatiSync(db: SupabaseClient, acc: Json): Promise<Json> {
  const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
  const set: Json = {};
  const prevT: Json = acc.config?.templates ?? {};

  // Los números traen el wabaId, sin el cual no se puede borrar una plantilla.
  try {
    const phones = await wati.listPhoneNumbers(creds);
    if (phones.length) {
      set.phone_numbers = phones.map((p) => ({ phone: p.phone, waba_id: p.wabaId, enabled: p.enabled }));
    }
  } catch (e) {
    console.warn("[channel-connect] phoneNumbers:", wati.humanError(e));
  }

  // Catálogo completo del tenant. Si WATI no deja leerlo, el error queda
  // guardado y visible (antes se tragaba con un console.warn).
  let catalogue: wati.WatiTemplate[] | null = null;
  let catalogueError: string | null = null;
  try { catalogue = await wati.listTemplates(creds); }
  catch (e) { catalogueError = wati.humanError(e); console.warn("[channel-connect] catálogo:", catalogueError); }

  // `items` (las tres ranuras viejas) se conserva tal cual: el motor la usa
  // para los pasos que aún no tienen plantilla elegida.
  set.templates = {
    ...prevT,
    all: catalogue ? catalogue.map(wati.trimTemplate) : (prevT.all ?? []),
    catalogue_error: catalogueError,
    error: null,
    synced_at: new Date().toISOString(),
  };
  set.webhook = await ensureWebhook(creds, acc.config?.webhook, webhookUrlFor(acc.webhook_secret), acc.config?.channel);

  await patchChannelConfig(db, acc.id, set);
  const { data: row, error: upErr } = await db
    .from("channel_accounts")
    .update({ status: "connected", last_error: null })
    .eq("id", acc.id)
    .select("*")
    .single();
  if (upErr) throw new Error(upErr.message);
  return row;
}

/** WABA id del número conectado: lo exige el borrado de plantillas. */
async function wabaIdFor(db: SupabaseClient, acc: Json): Promise<string> {
  const fromCfg = (acc.config?.phone_numbers ?? []).map((p: Json) => String(p.waba_id ?? "")).find(Boolean);
  if (fromCfg) return fromCfg;
  const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
  const phones = await wati.listPhoneNumbers(creds);
  const waba = phones.map((p) => p.wabaId).find(Boolean) ?? "";
  if (waba) {
    const cfg = { ...acc.config, phone_numbers: phones.map((p) => ({ phone: p.phone, waba_id: p.wabaId, enabled: p.enabled })) };
    await db.from("channel_accounts").update({ config: cfg }).eq("id", acc.id);
    acc.config = cfg;
  }
  return waba;
}

/** Valor de ejemplo que Meta pide por variable para poder revisar la plantilla. */
const EXAMPLE_DEFAULTS: Record<string, string> = {
  name: "Carlos",
  first_name: "Carlos",
  nombre: "Carlos",
  company: "Acme",
  empresa: "Acme",
  title: "Director de Operaciones",
  cargo: "Director de Operaciones",
  puesto: "Director de Operaciones",
  rol: "Director de Operaciones",
  full_name: "Carlos Ramírez",
  nombre_completo: "Carlos Ramírez",
  fullname: "Carlos Ramírez",
  compania: "Acme",
};

function exampleParamsFor(variables: string[], given: Json): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of variables) {
    out[v] = clean(given?.[v], 60) || EXAMPLE_DEFAULTS[v.toLowerCase()] || "ejemplo";
  }
  return out;
}

// ── WhatsApp directo con Meta (Embedded Signup v4) ──────────────────────────

/** Cuenta de WhatsApp con la que se envía (Meta si está conectada, si no WATI). */
async function loadActiveWhatsApp(db: SupabaseClient, userId: string): Promise<Json | null> {
  return await whatsapp.loadWhatsAppAccount(db, userId);
}

function metaEnv() {
  return {
    appId: (Deno.env.get("META_APP_ID") ?? "").trim(),
    appSecret: (Deno.env.get("META_APP_SECRET") ?? "").trim(),
    configId: (Deno.env.get("META_ES_CONFIG_ID") ?? "").trim(),
  };
}

/** Lo que el navegador necesita para abrir el popup (todo público). null = Meta no configurado. */
function metaSignupConfig(): Json | null {
  const e = metaEnv();
  if (!e.appId || !e.appSecret || !e.configId) return null;
  return { app_id: e.appId, config_id: e.configId, graph_version: meta.graphVersion() };
}

function randomPin(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}

function metaWebhookUrl(): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/meta-whatsapp-webhook`;
}

async function metaConnect(db: SupabaseClient, userId: string, payload: Json, cors: Record<string, string>): Promise<Response> {
  const env = metaEnv();
  if (!metaSignupConfig()) return json({ error: "meta_not_configured", message: "La conexión directa con Meta todavía no está activada en Predictable." }, 503, cors);
  const code = clean(payload.code, 2000);
  let wabaId = clean(payload.waba_id, 40).replace(/\D/g, "");
  let phoneNumberId = clean(payload.phone_number_id, 40).replace(/\D/g, "");
  const businessId = clean(payload.business_id, 40).replace(/\D/g, "");
  const coexistence = payload.mode === "coexistence";
  if (!code) return json({ error: "Meta no devolvió los datos de tu cuenta. Vuelve a abrir la ventana de Meta y termina todos los pasos." }, 400, cors);

  // 1. El código vence en ~30 s y es de un solo uso: se canjea primero.
  let token = "";
  // El redirect_uri con que se abrió la ventana de Meta: solo la página de
  // regreso de Predictable (meta-callback.html), por https.
  const redirectUri = clean(payload.redirect_uri, 300);
  if (redirectUri && !/^https:\/\/[a-z0-9.-]+\/meta-callback\.html$/i.test(redirectUri)) return json({ error: "redirect_uri inválido." }, 400, cors);
  try { token = await meta.exchangeCode(env.appId, env.appSecret, code, redirectUri); }
  catch (e) {
    // Configuración de la app de Meta, no un problema del cliente: se dice qué falta.
    if (meta.isRedirectMismatch((e as meta.MetaError)?.body)) {
      console.error("[channel-connect] meta redirect_uri:", redirectUri, meta.humanError(e));
      return json({ error: "meta_redirect_uri", message: `La app de Meta no tiene autorizada la página de regreso. En developers.facebook.com → Inicio de sesión con Facebook para empresas → Configuración, agrega ${redirectUri || "https://predictableai.vanarsi.com/meta-callback.html"} en «URI de redireccionamiento de OAuth válidos» y guarda.` }, 400, cors);
    }
    return json({ error: "Meta no aceptó la autorización (puede haber vencido): vuelve a intentarlo. " + meta.humanError(e) }, 400, cors);
  }

  // 2. No se confía en el WABA que manda el navegador: tiene que estar entre
  //    los que el cliente le dio a este token.
  let granted: string[] = [];
  let debug: Json = null;
  let debugErr = "";
  try { debug = await meta.debugToken(env.appId, env.appSecret, token); granted = meta.wabaIdsFromDebug(debug); }
  catch (e) { debugErr = meta.humanError(e); console.warn("[channel-connect] debug_token:", debugErr); }

  // Sin el aviso del popup (no siempre llega), el WABA sale del token: los
  // autorizados y, si no hay, los de los portafolios autorizados. Se prefiere
  // el que tiene el número elegido; si no, el primero con números.
  if (!wabaId) {
    let candidates = granted;
    if (!candidates.length && debug) {
      for (const biz of meta.businessIdsFromDebug(debug)) candidates = candidates.concat(await meta.businessWabaIds(token, biz));
    }
    for (const id of candidates) {
      try {
        const ph = await meta.listPhones(token, id);
        if (phoneNumberId ? ph.some((p) => p.id === phoneNumberId) : ph.length) { wabaId = id; break; }
      } catch { /* sigue con el siguiente */ }
    }
    if (!wabaId) {
      console.error("[channel-connect] meta sin WABA:", JSON.stringify({ es_event: payload.es_event ?? null, scopes: debug ? meta.scopesSummary(debug) : null, debugErr }));
      return json({
        error: "meta_no_waba",
        message: "Meta autorizó a Predictable, pero no dijo qué cuenta de WhatsApp elegiste (suele pasar cuando Meta reutiliza una autorización anterior y no muestra los pasos de WhatsApp). Escribe el ID de tu cuenta de WhatsApp Business en el campo de esta ventana y vuelve a abrir Meta. "
          + `(Detalle para soporte: aviso de Meta «${clean(payload.es_event, 60) || "ninguno"}»; permisos: ${debug ? meta.scopesSummary(debug) : "no se pudieron leer: " + debugErr}.)`,
      }, 400, cors);
    }
  }
  const owns = granted.length ? granted.includes(wabaId) : await meta.canReadWaba(token, wabaId);
  if (!owns) return json({ error: "Esa cuenta de WhatsApp no es la que autorizaste en la ventana de Meta. Vuelve a conectarla." }, 403, cors);

  // 3. El número: el que eligió en el popup o, si no lo informó, el primero
  //    del WABA. Tiene que ser DE ese WABA: el webhook enruta por
  //    phone_number_id, y aceptar uno ajeno desviaría las respuestas de otro
  //    negocio a esta cuenta.
  let phones: meta.PhoneInfo[] = [];
  try { phones = await meta.listPhones(token, wabaId); }
  catch (e) { return json({ error: "No pudimos leer los números de tu cuenta de WhatsApp: " + meta.humanError(e) }, 400, cors); }
  if (!phoneNumberId) phoneNumberId = phones[0]?.id ?? "";
  if (!phoneNumberId) return json({ error: "Tu cuenta de WhatsApp Business no tiene un número todavía. Vuelve a abrir la ventana de Meta y agrega tu número." }, 400, cors);
  if (!phones.some((p) => p.id === phoneNumberId)) return json({ error: "Ese número no pertenece a la cuenta de WhatsApp que autorizaste. Vuelve a conectarlo." }, 403, cors);
  const { data: taken } = await db.from("channel_accounts").select("user_id")
    .eq("provider", "meta").eq("status", "connected").eq("config->>phone_number_id", phoneNumberId).neq("user_id", userId).limit(1);
  if (taken?.length) return json({ error: "Ese número de WhatsApp ya está conectado en otra cuenta de Predictable. Desconéctalo allá primero." }, 409, cors);

  const { data: prev } = await db.from("channel_accounts").select("*").eq("user_id", userId).eq("provider", "meta").maybeSingle();
  const prevSecret = prev ? whatsapp.metaSecret(prev) : { access_token: "", pin: "" };
  const samePhone = prev?.config?.phone_number_id === phoneNumberId;
  const pin = samePhone && prevSecret.pin ? prevSecret.pin : randomPin();

  let phone: meta.PhoneInfo | null = null;
  try { phone = await meta.getPhone(token, phoneNumberId); } catch (e) { console.warn("[channel-connect] phone:", meta.humanError(e)); }

  // 4. Registro en la Cloud API: solo un número NUEVO. Uno de coexistencia
  //    ya está registrado (y sigue en la app del teléfono): no se toca.
  const problems: string[] = [];
  let registered = coexistence || (samePhone && !!prev?.config?.registered_at);
  if (!registered) {
    try { await meta.registerPhone(token, phoneNumberId, pin); registered = true; }
    catch (e) { problems.push("No pudimos activar el número en la API de WhatsApp: " + meta.humanError(e)); }
  }

  // 5. Sin esta suscripción Meta no manda ni respuestas ni recibos, y no avisa.
  let subscribed = false;
  try { await meta.subscribeApp(token, wabaId); subscribed = true; }
  catch (e) { problems.push("No pudimos suscribir Predictable a los mensajes de tu cuenta: " + meta.humanError(e)); }

  // 6. Coexistencia: contactos e historial de la app (una vez, dentro de 24 h).
  const coex: Json = coexistence ? { ...(prev?.config?.coexistence ?? {}), onboarded_at: prev?.config?.coexistence?.onboarded_at ?? new Date().toISOString() } : null;
  if (coexistence) {
    for (const t of ["smb_app_state_sync", "history"] as const) {
      if (coex[t]?.request_id) continue;
      try { coex[t] = { request_id: await meta.requestSmbSync(token, phoneNumberId, t), at: new Date().toISOString() }; }
      catch (e) { coex[t] = { error: meta.humanError(e), at: new Date().toISOString() }; }
    }
  }

  const sender = {
    name: clean(payload.sender?.name, 80) || prev?.config?.sender?.name || "",
    role: clean(payload.sender?.role, 80) || prev?.config?.sender?.role || "",
    company: clean(payload.sender?.company, 80) || prev?.config?.sender?.company || "",
  };
  const config: Json = {
    ...(samePhone ? (prev?.config ?? {}) : {}),
    waba_id: wabaId,
    phone_number_id: phoneNumberId,
    business_id: businessId || prev?.config?.business_id || null,
    mode: coexistence ? "coexistence" : "cloud_api",
    phone: phone?.display_phone_number || (samePhone ? prev?.config?.phone : "") || "",
    verified_name: phone?.verified_name || "",
    phone_numbers: [{ phone: whatsapp.digits(phone?.display_phone_number), waba_id: wabaId, enabled: true }],
    sender,
    registered_at: registered ? (samePhone && prev?.config?.registered_at) || new Date().toISOString() : null,
    webhook: { ...(samePhone ? prev?.config?.webhook ?? {} : {}), url: metaWebhookUrl(), registered: subscribed, subscribed_at: subscribed ? new Date().toISOString() : null },
    ...(coex ? { coexistence: coex } : {}),
    connected_at: new Date().toISOString(),
  };
  if (!samePhone) {
    // Otro número: lo de antes (bloqueos, fallas de plantilla) era de aquel.
    for (const k of ["send_block", "template_faults", "quality", "templates"]) delete config[k];
  }
  const { data: row, error } = await saveSingleAccount(db, userId, "meta", {
    config,
    secret: JSON.stringify({ access_token: token, pin }),
    webhook_secret: prev?.webhook_secret || randomSecret(),
    status: problems.length ? "error" : "connected",
    last_error: problems.length ? problems.join(" ").slice(0, 500) : null,
  });
  if (error) {
    const dup = /channel_accounts_meta_phone_uniq|duplicate key/i.test(error.message);
    return json({ error: dup ? "Ese número de WhatsApp ya está conectado en otra cuenta de Predictable." : "No se pudo guardar la cuenta: " + error.message }, dup ? 409 : 500, cors);
  }
  const acc = await whatsapp.syncMetaAccount(db, row, { templates: true, phone: true });
  return json({ account: publicRow({ ...row, config: acc.config }), problems }, 200, cors);
}

/** sync_templates / create_template / delete_template / verify_webhook sobre una cuenta de Meta. */
async function metaTemplateAction(db: SupabaseClient, acc: Json, action: string, payload: Json, cors: Record<string, string>): Promise<Response> {
  const creds = whatsapp.metaCreds(acc);
  const reload = async () => {
    const { data } = await db.from("channel_accounts").select("*").eq("id", acc.id).maybeSingle();
    return publicRow(data);
  };
  if (action === "sync_templates") {
    await whatsapp.syncMetaAccount(db, acc, { templates: true, phone: true });
    return json({ account: await reload() }, 200, cors);
  }
  if (action === "verify_webhook") {
    // Volver a suscribir la app es idempotente: es lo único que se puede
    // "reintentar" del lado de Meta (la URL del webhook es de la app).
    let subscribed = false, err: string | null = null;
    try { await meta.subscribeApp(creds.token, creds.wabaId); subscribed = true; } catch (e) { err = meta.humanError(e); }
    const webhook = { ...(acc.config?.webhook ?? {}), url: metaWebhookUrl(), registered: subscribed || !!acc.config?.webhook?.registered, error: err, checked_at: new Date().toISOString() };
    await patchChannelConfig(db, acc.id, { webhook });
    return json({ account: await reload() }, 200, cors);
  }
  if (action === "create_template") {
    let draft: wati.TemplateDraft;
    try { draft = wati.validateTemplateDraft(payload); } catch (e) { return json({ error: whatsapp.humanError(e) }, 400, cors); }
    let existing: meta.TemplateRow[] = [];
    try { existing = await meta.listTemplates(creds.token, creds.wabaId); } catch (e) { return json({ error: meta.humanError(e) }, 400, cors); }
    const clash = existing.find((t) => t.name === draft.name);
    if (clash) {
      return json({
        error: /delet/i.test(clash.status)
          ? `Ya tuviste una plantilla llamada "${draft.name}" y la borraste. Meta no libera ese nombre en 30 días: elige uno distinto.`
          : `Ya tienes una plantilla llamada "${draft.name}" (${clash.status}). Elige otro nombre.`,
      }, 400, cors);
    }
    try { await meta.createTemplate(creds.token, creds.wabaId, draft, exampleParamsFor(draft.variables, payload.examples)); }
    catch (e) { return json({ error: "Meta no aceptó la plantilla: " + meta.humanError(e) }, 400, cors); }
    await whatsapp.syncMetaAccount(db, acc, { templates: true });
    return json({ account: await reload(), name: draft.name }, 200, cors);
  }
  // delete_template
  const name = clean(payload.name, 200);
  if (!name) return json({ error: "Falta el nombre de la plantilla." }, 400, cors);
  const language = /^[a-z]{2}(_[A-Za-z]{2})?$/.test(String(payload.language ?? "")) ? String(payload.language) : "";
  // Con idioma se borra solo esa traducción (hsm_id); sin él, todas las del nombre.
  const row = language ? (acc.config?.templates?.all ?? []).find((t: Json) => t?.name === name && t?.language === language) : null;
  try { await meta.deleteTemplate(creds.token, creds.wabaId, name, row?.id || undefined); }
  catch (e) { return json({ error: "Meta no pudo borrarla: " + meta.humanError(e) }, 400, cors); }
  await whatsapp.syncMetaAccount(db, acc, { templates: true });
  return json({ account: await reload() }, 200, cors);
}

// ── Handler ─────────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("Origin") ?? "*");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405, cors);

  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: { user }, error: authErr } = await createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
  ).auth.getUser(token);
  if (authErr || !user) return json({ error: "Unauthorized" }, 401, cors);

  let body: { action?: string; payload?: Json };
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400, cors); }
  const action = String(body.action ?? "");
  const payload: Json = body.payload ?? {};
  const db = svc();

  const loadAccount = async (provider: string) => {
    const { data } = await db.from("channel_accounts").select("*").eq("user_id", user.id).eq("provider", provider).maybeSingle();
    return data ?? null;
  };

  // Perfil de LinkedIn que el usuario ya conectó (la config sobrevive a «Desconectar»).
  const linkedinIdentity = (row: Json | null): unipile.LinkedinIdentity => ({
    providerId: row?.config?.provider_id ?? null,
    publicIdentifier: row?.config?.public_identifier ?? null,
  });
  // Una cuenta de Unipile atada a OTRO usuario nunca se adopta.
  const unipileHeldByOther = async (accountId: string): Promise<boolean> => {
    const { data } = await db.from("channel_accounts").select("user_id").eq("provider", "unipile").eq("secret", accountId).neq("user_id", user.id).limit(1);
    return !!(data && data.length);
  };
  // Cuentas de LinkedIn propias (2026-11-25: puede haber varias), la principal primero.
  const linkedinRows = () => liAccounts.loadAccounts(db, user.id);
  const visibleLinkedin = (rows: Json[]) => rows.filter((r) => r.status !== "disconnected");
  const linkedinPayload = (rows: Json[]) => ({
    account: publicRow(visibleLinkedin(rows)[0] ?? rows[0] ?? null),
    accounts: visibleLinkedin(rows).map(publicRow),
  });
  // La fila sobre la que actúa la petición: la que nombra o, si no, la principal.
  const linkedinTarget = (rows: Json[], id: unknown): Json | null => {
    const want = clean(id, 60);
    if (want) return rows.find((r) => String(r.id) === want) ?? null;
    return visibleLinkedin(rows)[0] ?? rows[0] ?? null;
  };

  try {
    if (action === "status") {
      const [w, m, d, a, li, apolloPlatform] = await Promise.all([
        loadAccount("wati"), loadAccount("meta"), loadAccount("dripify"), loadAccount("apollo"), linkedinRows(),
        // Los «datos integrados» de Buscar y el enriquecimiento usan esta key
        // cuando el usuario no conectó su Apollo: la UI avisa si no sirve.
        apollo.platformApolloHealth(payload?.recheck_apollo === true),
      ]);
      return json({
        wati: publicRow(w),
        meta: publicRow(m),
        whatsapp: publicRow(whatsapp.pickWhatsAppAccount([w, m])),
        dripify: publicRow(d),
        apollo: publicRow(a),
        // `unipile` = la cuenta principal (compatibilidad); `unipile_accounts` = todas.
        unipile: linkedinPayload(li).account,
        unipile_accounts: linkedinPayload(li).accounts,
        linkedin_max_accounts: liAccounts.maxAccounts(),
        apollo_oauth_available: apollo.oauthAvailable(),
        apollo_platform: apolloPlatform,
        linkedin_native_available: !!unipile.unipileEnv() && !!(Deno.env.get("UNIPILE_WEBHOOK_SECRET") ?? "").trim(),
        linkedin_limits: LINKEDIN_LIMITS,
        linkedin_limits_max: LINKEDIN_LIMIT_CEILINGS,
        meta_signup: metaSignupConfig(),
      }, 200, cors);
    }

    if (action === "linkedin_auth_url") {
      const env = unipile.unipileEnv();
      const hookSecret = (Deno.env.get("UNIPILE_WEBHOOK_SECRET") ?? "").trim();
      if (!env || !hookSecret) {
        return json({ error: "linkedin_native_not_configured", message: "Conectar tu propia cuenta de LinkedIn todavía no está habilitado. Mientras tanto puedes usar Dripify." }, 503, cors);
      }
      const ret = clean(payload.return_url, 500);
      if (!/^https:\/\//i.test(ret) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(ret)) return json({ error: "return_url inválido." }, 400, cors);
      const sep = ret.includes("?") ? "&" : "?";
      const hookUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/unipile-webhook?key=${hookSecret}`;
      // Los webhooks son de la cuenta de la plataforma: se registran una vez.
      // Si falla no se bloquea la conexión (la sincronización de cada 15 min
      // cubre las aceptaciones; los mensajes esperan al próximo intento).
      try { await unipile.ensureWebhooks(env, hookUrl, hookSecret); } catch (e) { console.warn("[channel-connect] unipile webhooks:", unipile.humanError(e)); }
      const rows = await linkedinRows();
      // `add` = conectar OTRA cuenta; `account_id` = volver a conectar esa; sin
      // ninguno de los dos, la principal (o la primera, si no hay ninguna).
      const adding = payload.add === true;
      const prev = adding ? null : linkedinTarget(rows, payload.account_id);
      if (!adding && payload.account_id && !prev) return json({ error: "No encontramos esa cuenta de LinkedIn." }, 404, cors);
      const max = liAccounts.maxAccounts();
      if (!prev && liAccounts.activeCount(rows) >= max) {
        return json({ error: "linkedin_account_limit", message: new unipile.LinkedinAccountLimitError(max).message, max }, 409, cors);
      }
      const state = await unipile.signState(hookSecret, user.id);
      // ¿Ya hay en Unipile una cuenta de LinkedIn de este usuario que funciona
      // (la conectó antes con este mismo link firmado) pero Predictable la
      // tiene desconectada o con otro id? Se adopta sin abrir otro login:
      // pedir un link nuevo en ese caso puede fallar con «No client session»
      // y dejaba al usuario sin poder conectar una cuenta que ya funcionaba.
      // Nunca al AGREGAR una cuenta (ahí el usuario quiere iniciar sesión con
      // otro perfil) ni una que ya está guardada en otra de sus filas.
      const prevUsable = !!prev?.secret && prev.status === "connected";
      if (!adding && !prevUsable) {
        try {
          const { items } = await unipile.listLinkedinAccounts(env);
          const taken = new Set(rows.filter((r) => r.secret && r.id !== prev?.id).map((r) => String(r.secret)));
          const free = items.filter((a) => !taken.has(String(a?.id ?? "")));
          const identity = linkedinIdentity(prev);
          const found = identity.providerId || identity.publicIdentifier
            ? unipile.pickAccountByIdentity(free, identity)
            : unipile.pickAccountByName(free, state);
          if (found && unipile.accountUsable(found.status) && !(await unipileHeldByOther(found.id))) {
            const saved = await unipile.saveAccount(db, user.id, found, new Date(), prev?.id ?? null);
            return json({ ...linkedinPayload(await linkedinRows()), account: publicRow(saved), adopted: true }, 200, cors);
          }
        } catch (e) {
          if (e instanceof unipile.LinkedinAccountLimitError) return json({ error: "linkedin_account_limit", message: e.message, max: e.max }, 409, cors);
          console.warn("[channel-connect] unipile buscar cuenta existente:", unipile.humanError(e));
        }
      }
      const linkInput = {
        state,
        notifyUrl: hookUrl,
        successUrl: `${ret}${sep}linkedin=ok`,
        failureUrl: `${ret}${sep}linkedin=error`,
      };
      const reconnectId = prev?.secret && prev.status !== "disconnected" ? prev.secret : null;
      let url: string;
      try {
        try {
          url = await unipile.hostedLink(env, { ...linkInput, reconnectAccountId: reconnectId });
        } catch (e) {
          // Reconectar la cuenta anterior falla si su sesión en Unipile está
          // detenida (`no_client_session`) o la cuenta ya no existe allá: en
          // vez de dejar al usuario sin poder conectar, se abre un link nuevo
          // (`create`). La cuenta nueva reemplaza a la anterior al llegar el aviso.
          if (!reconnectId || !unipile.shouldFallbackToCreate(e)) throw e;
          console.warn("[channel-connect] unipile reconnect falló, se crea una conexión nueva:", unipile.humanError(e));
          url = await unipile.hostedLink(env, { ...linkInput, reconnectAccountId: null });
        }
      } catch (e) {
        if (!(e instanceof unipile.UnipileError)) throw e;
        console.warn("[channel-connect] unipile link:", e.status, e.type, e.message);
        const detail = [e.type, e.status, e.message].filter(Boolean).join(" · ");
        // Lo que respondió Unipile, tal cual, a la vista: sin acceso a los logs no había forma de saber la causa.
        return json({ error: "linkedin_link_failed", message: `${unipile.humanLinkError(e)} (Unipile: ${detail})`, detail }, e.status >= 400 && e.status < 500 ? 400 : 502, cors);
      }
      return json({ url }, 200, cors);
    }

    if (action === "linkedin_refresh") {
      const env = unipile.unipileEnv();
      const hookSecret = (Deno.env.get("UNIPILE_WEBHOOK_SECRET") ?? "").trim();
      if (!env || !hookSecret) return json({ error: "linkedin_native_not_configured" }, 503, cors);
      const rows = await linkedinRows();
      const now = new Date();
      // Estado al día de cada cuenta guardada.
      for (const row of rows) {
        if (!row.secret || row.status === "disconnected") continue;
        try { await unipile.saveAccount(db, user.id, await unipile.getAccount(env, row.secret), now, row.id); }
        catch (e) { console.warn("[channel-connect] unipile refresh:", unipile.humanError(e)); }
      }
      // El aviso de Unipile todavía no llegó (o no llegó nunca): se buscan las
      // cuentas con el estado firmado del link, que Unipile guarda como nombre.
      let limit: string | null = null;
      try {
        const state = await unipile.signState(hookSecret, user.id);
        const { accounts } = await unipile.listLinkedinAccounts(env);
        const saved = new Set((await linkedinRows()).filter((r) => r.secret).map((r) => String(r.secret)));
        for (const acc of accounts) {
          if (saved.has(acc.id) || !unipile.accountUsable(acc.status) || acc.rawName !== state) continue;
          if (await unipileHeldByOther(acc.id)) continue;
          try { await unipile.saveAccount(db, user.id, acc, now); }
          catch (e) {
            if (!(e instanceof unipile.LinkedinAccountLimitError)) throw e;
            limit = e.message;
            // No cabe: se borra en el proveedor para que no quede cobrándose.
            try { await unipile.deleteAccount(env, acc.id); } catch (de) { console.warn("[channel-connect] unipile delete:", unipile.humanError(de)); }
          }
        }
      } catch (e) { console.warn("[channel-connect] unipile buscar cuentas:", unipile.humanError(e)); }
      return json({ ...linkedinPayload(await linkedinRows()), ...(limit ? { limit_message: limit } : {}) }, 200, cors);
    }

    if (action === "linkedin_limits") {
      const acc = linkedinTarget(await linkedinRows(), payload.account_id);
      if (!acc || acc.status === "disconnected") return json({ error: "linkedin_not_connected" }, 428, cors);
      // Por encima de lo recomendado corre bajo el riesgo del usuario (2026-11-06):
      // hay que aceptarlo explícitamente y queda la fecha en la cuenta.
      const { limits, aboveRecommended, clamped } = normalizeUserLimits(payload);
      if (aboveRecommended && payload.accept_risk !== true) {
        return json({ error: "linkedin_limits_risk_required", limits, recommended: LINKEDIN_LIMITS }, 400, cors);
      }
      const patch: Record<string, unknown> = { limits, limits_risk_accepted_at: aboveRecommended ? new Date().toISOString() : null };
      const config = await patchChannelConfig(db, acc.id, patch);
      return json({ ...linkedinPayload(await linkedinRows()), account: publicRow({ ...acc, config: config ?? { ...acc.config, ...patch } }), limits, clamped }, 200, cors);
    }

    if (action === "meta_connect") {
      return await metaConnect(db, user.id, payload, cors);
    }

    if (action === "set_quality_guard") {
      const acc = await loadAccount("meta");
      if (!acc || acc.status !== "connected") return json({ error: "whatsapp_not_connected" }, 428, cors);
      await patchChannelConfig(db, acc.id, { quality_guard: payload.enabled !== false });
      const { data: row } = await db.from("channel_accounts").select("*").eq("id", acc.id).maybeSingle();
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Plantillas, tope y webhook de una cuenta de Meta: mismas acciones que
    // WATI, contra la Graph API.
    if (["sync_templates", "create_template", "delete_template", "verify_webhook"].includes(action)) {
      const active = await loadActiveWhatsApp(db, user.id);
      if (active?.provider === "meta") return await metaTemplateAction(db, active, action, payload, cors);
    }

    if (action === "apollo_auth_url") {
      const creds = apollo.oauthCredentials();
      const clientId = (Deno.env.get("APOLLO_OAUTH_CLIENT_ID") ?? "").trim();
      if (!clientId || !creds) {
        return json({
          error: "apollo_oauth_not_configured",
          message: "La conexión de email con tu propia cuenta todavía no está habilitada. Mientras tanto usamos la cuenta de la plataforma.",
        }, 503, cors);
      }
      const redirectUri = clean(payload.redirect_uri, 500);
      if (!/^https:\/\//i.test(redirectUri)) return json({ error: "redirect_uri inválido (Apollo exige https)." }, 400, cors);
      const state = await signState(user.id);
      return json({ url: apollo.authorizeUrl(clientId, redirectUri, state) }, 200, cors);
    }

    if (action === "apollo_connect") {
      if (!apollo.oauthAvailable()) return json({ error: "apollo_oauth_not_configured" }, 503, cors);
      const code = clean(payload.code, 2000);
      const redirectUri = clean(payload.redirect_uri, 500);
      if (!code) return json({ error: "Falta el código de autorización de Apollo." }, 400, cors);
      if (!(await verifyState(String(payload.state ?? ""), user.id))) {
        return json({ error: "La autorización venció o no corresponde a esta sesión. Vuelve a intentarlo." }, 400, cors);
      }
      let tokens: apollo.ApolloTokens;
      try {
        tokens = await apollo.exchangeCode(code, redirectUri);
      } catch (e) {
        return json({ error: apollo.humanError(e) }, e instanceof apollo.ApolloError && e.status >= 500 ? 502 : 400, cors);
      }
      const headers = apollo.bearer(tokens.access_token);
      let profile: { id: string; email: string; name: string };
      try {
        profile = await apollo.fetchProfile(headers);
      } catch (e) {
        return json({ error: "Apollo autorizó pero no devolvió el perfil: " + apollo.humanError(e) }, 502, cors);
      }
      let emailAccounts: apollo.ApolloEmailAccount[] = [];
      try {
        emailAccounts = await apollo.fetchEmailAccounts(headers);
      } catch (e) {
        // Sin buzón conectado en Apollo se puede buscar igual; el envío de
        // email avisará "sin cuenta remitente".
        console.warn("[channel-connect] apollo email_accounts:", apollo.humanError(e));
      }
      const prev = await loadAccount("apollo");
      const config = {
        email: profile.email,
        name: profile.name,
        apollo_user_id: profile.id,
        email_accounts: emailAccounts.map((a) => ({ id: a.id, email: a.email, default: a.default, active: a.active !== false })),
        ...keepDefaultEmailAccount(prev?.config, emailAccounts),
        scope: tokens.scope ?? null,
        token_expires_at: tokens.expires_at,
        connected_at: new Date().toISOString(),
      };
      const { data: row, error } = await saveSingleAccount(db, user.id, "apollo", {
          config,
          secret: JSON.stringify(tokens),
          // Apollo no manda webhooks a esta cuenta; la columna es NOT NULL.
          webhook_secret: prev?.webhook_secret || randomSecret(),
          status: "connected",
          last_error: null,
        });
      if (error) throw new Error("No se pudo guardar la cuenta: " + error.message);
      if (contactIdsFromOtherAccount(prev?.config, profile.id)) await forgetApolloContacts(db, user.id);
      return json({ apollo: publicRow(row), account: publicRow(row) }, 200, cors);
    }

    // Master API key propia, el camino que NO depende de que Apollo apruebe la
    // app de partner (mismo patrón que WATI/Dripify: el usuario pega su token).
    // Sin esto todo el mundo cae en APOLLO_API_KEY, que es OTRA cuenta de
    // Apollo: las listas del usuario no se ven y lo que crea aquí no llega allá.
    if (action === "apollo_connect_key") {
      const apiKey = clean(payload.api_key, 200);
      if (!apiKey) return json({ error: "Pega tu API key de Apollo." }, 400, cors);
      const headers = { "x-api-key": apiKey };

      let profile: { id: string; email: string; name: string };
      try {
        profile = await apollo.fetchProfile(headers);
      } catch (e) {
        const status = e instanceof apollo.ApolloError ? e.status : 502;
        return json({
          error: status === 401 || status === 403
            ? "Apollo rechazó esa API key. Revisa que la copiaste completa y que sigue activa."
            : "No se pudo validar la API key: " + apollo.humanError(e),
        }, status === 401 || status === 403 ? 400 : 502, cors);
      }

      // (La sonda de master key vía /labels se quitó el 2026-09-25: "Importar
      // desde Apollo" ya no existe y apollo-proxy no permite /labels, así que
      // marcaba como error una conexión que funcionaba.)
      let emailAccounts: apollo.ApolloEmailAccount[] = [];
      try {
        emailAccounts = await apollo.fetchEmailAccounts(headers);
      } catch (e) {
        console.warn("[channel-connect] apollo email_accounts:", apollo.humanError(e));
      }

      const prev = await loadAccount("apollo");
      const config = {
        auth_mode: "api_key",
        email: profile.email,
        name: profile.name,
        apollo_user_id: profile.id,
        email_accounts: emailAccounts.map((a) => ({ id: a.id, email: a.email, default: a.default, active: a.active !== false })),
        ...keepDefaultEmailAccount(prev?.config, emailAccounts),
        connected_at: new Date().toISOString(),
      };
      const { data: row, error } = await saveSingleAccount(db, user.id, "apollo", {
          config,
          secret: apiKey,
          webhook_secret: prev?.webhook_secret || randomSecret(),
          status: "connected",
          last_error: null,
        });
      if (error) throw new Error("No se pudo guardar la cuenta: " + error.message);
      if (contactIdsFromOtherAccount(prev?.config, profile.id)) await forgetApolloContacts(db, user.id);
      return json({ apollo: publicRow(row), account: publicRow(row) }, 200, cors);
    }

    if (action === "connect_wati") {
      const endpoint = wati.normalizeEndpoint(payload.endpoint);
      // WATI muestra el token como "Bearer eyJ…" en su página API Docs: si el
      // usuario lo pega tal cual, se quita el prefijo para no duplicarlo.
      const tokenIn = clean(payload.token, 4000).replace(/^bearer\s+/i, "");
      if (!tokenIn) return json({ error: "Pega el token de la API de WATI." }, 400, cors);
      const sender: Sender = {
        name: clean(payload.sender?.name, 80),
        role: clean(payload.sender?.role, 80),
        company: clean(payload.sender?.company, 80),
      };
      if (!sender.name || !sender.company) {
        return json({ error: "Escribe tu nombre y tu empresa: los usamos para sugerirte el texto de tus plantillas." }, 400, cors);
      }
      const creds: wati.WatiCreds = { endpoint, token: tokenIn };

      // 1. Validación real contra WATI.
      let channels: wati.WatiChannel[] = [];
      try {
        channels = await wati.listChannels(creds);
      } catch (e) {
        return json({ error: wati.humanError(e) }, 400, cors);
      }
      // El "canal" utilizable en la API es el NÚMERO (51913242679), no el
      // nombre "Default" que devuelve /channels en tenants de un solo número.
      let phones: wati.WatiPhoneNumber[] = [];
      try { phones = await wati.listPhoneNumbers(creds); } catch (e) { console.warn("[channel-connect] phoneNumbers:", wati.humanError(e)); }
      const requested = wati.digits(clean(payload.channel, 80));
      const enabled = phones.filter((p) => p.enabled);
      const channel = (requested && enabled.some((p) => p.phone === requested) ? requested : "") || enabled[0]?.phone || phones[0]?.phone || "";

      // 2. Guardar la cuenta (reutiliza el secreto del webhook al reconectar,
      //    así la URL ya registrada en WATI sigue siendo válida).
      const prev = await loadAccount("wati");
      const webhookSecret = prev?.webhook_secret || randomSecret();
      const webhookUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/wati-webhook?key=${webhookSecret}`;

      // 3. Catálogo completo del tenant. Predictable no crea plantillas por su
      //    cuenta (2026-10-02): el usuario crea las suyas desde la pestaña de
      //    WhatsApp y elige una en cada paso de cada campaña. Si WATI no deja
      //    leerlo, el error queda guardado.
      let catalogue: wati.WatiTemplate[] | null = null;
      let catalogueError: string | null = null;
      try { catalogue = await wati.listTemplates(creds); }
      catch (e) { catalogueError = wati.humanError(e); console.warn("[channel-connect] catálogo:", catalogueError); }
      const prevT: Json = prev?.config?.templates ?? {};
      const templates: Json = {
        ...(prevT.items ? { items: prevT.items } : {}),
        all: catalogue ? catalogue.map(wati.trimTemplate) : (prevT.all ?? []),
        catalogue_error: catalogueError,
        error: null,
        synced_at: new Date().toISOString(),
      };

      // 4. Webhook (mejor esfuerzo: la API de WATI solo permite crearlos).
      const webhook = await ensureWebhook(creds, prev?.config?.webhook, webhookUrl, channel);

      const config = {
        endpoint,
        channel,
        channels: channels.map((c) => ({ id: c.id, name: c.name })),
        phone_numbers: phones.map((p) => ({ phone: p.phone, waba_id: p.wabaId, enabled: p.enabled })),
        sender,
        templates,
        webhook,
        connected_at: new Date().toISOString(),
      };
      const { data: row, error } = await saveSingleAccount(db, user.id, "wati", {
          config,
          secret: tokenIn,
          webhook_secret: webhookSecret,
          status: "connected",
          last_error: null,
        });
      if (error) throw new Error("No se pudo guardar la cuenta: " + error.message);
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Relee desde WATI el catálogo (estados de Meta), los números y el webhook.
    // Ya no recrea nada: una plantilla borrada o rechazada se reemplaza
    // creando otra y eligiéndola en los pasos de las campañas que la usaban.
    if (action === "sync_templates") {
      const acc = await loadAccount("wati");
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      const row = await saveWatiSync(db, acc);
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Crear una plantilla propia desde Predictable y mandarla a revisión de Meta.
    if (action === "create_template") {
      const acc = await loadAccount("wati");
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      let draft: wati.TemplateDraft;
      try { draft = wati.validateTemplateDraft(payload); }
      catch (e) { return json({ error: wati.humanError(e) }, 400, cors); }

      const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
      // Meta no permite dos plantillas con el mismo nombre, ni reutilizar el de
      // una borrada (lo bloquea 30 días): se avisa antes de quemarlo.
      let existing: wati.WatiTemplate[] = [];
      try { existing = await wati.listTemplates(creds); }
      catch (e) { return json({ error: wati.humanError(e) }, 400, cors); }
      const clash = existing.find((t) => t.name === draft.name);
      if (clash) {
        return json({
          error: /delet/i.test(clash.status)
            ? `Ya tuviste una plantilla llamada "${draft.name}" y la borraste. Meta no libera ese nombre en 30 días: elige uno distinto.`
            : `Ya tienes una plantilla llamada "${draft.name}" (${clash.status}). Elige otro nombre.`,
        }, 400, cors);
      }

      try {
        await wati.createTemplate(creds, {
          name: draft.name,
          language: draft.language,
          body: draft.body,
          exampleParams: exampleParamsFor(draft.variables, payload.examples),
          quickReplies: draft.quickReplies,
          category: draft.category,
          footer: draft.footer,
        });
      } catch (e) {
        return json({ error: "Meta no aceptó la plantilla: " + wati.humanError(e) }, 400, cors);
      }
      const row = await saveWatiSync(db, acc);
      return json({ account: publicRow(row), name: draft.name }, 200, cors);
    }

    // Borrar una plantilla en WATI (y en Meta) desde Predictable.
    if (action === "delete_template") {
      const acc = await loadAccount("wati");
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      const name = clean(payload.name, 200);
      if (!name) return json({ error: "Falta el nombre de la plantilla." }, 400, cors);
      const language = /^[a-z]{2}(_[A-Za-z]{2})?$/.test(String(payload.language ?? "")) ? String(payload.language) : undefined;

      let waba = "";
      try { waba = await wabaIdFor(db, acc); }
      catch (e) { return json({ error: wati.humanError(e) }, 400, cors); }
      if (!waba) {
        return json({ error: "No pudimos leer el WABA id de tu número de WhatsApp, que es lo que WATI exige para borrar. Pulsa \"Sincronizar\" y vuelve a intentarlo." }, 400, cors);
      }

      const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
      try { await wati.deleteTemplate(creds, waba, name, language); }
      catch (e) { return json({ error: "WATI no pudo borrarla: " + wati.humanError(e) }, 400, cors); }

      const row = await saveWatiSync(db, acc);
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Buzón de Apollo desde el que salen los emails por defecto (campañas sin
    // buzón propio y respuestas de la Bandeja). Vacío = el predeterminado de Apollo.
    if (action === "set_default_email_account") {
      const acc = await loadAccount("apollo");
      if (!acc || acc.status !== "connected") return json({ error: "apollo_not_connected" }, 428, cors);
      const id = clean(payload.email_account_id, 100);
      if (!id) {
        await patchChannelConfig(db, acc.id, {}, ["default_email_account_id"]);
      } else {
        const known = Array.isArray(acc.config?.email_accounts) ? acc.config.email_accounts : [];
        if (!known.some((a: { id?: unknown }) => String(a?.id) === id)) return json({ error: "Ese buzón no está en tu cuenta de Apollo. Reconecta para releerlos." }, 400, cors);
        await patchChannelConfig(db, acc.id, { default_email_account_id: id });
      }
      const { data: row } = await db.from("channel_accounts").select("*").eq("id", acc.id).maybeSingle();
      return json({ account: publicRow(row), apollo: publicRow(row) }, 200, cors);
    }

    // «Meta ya aprobó mi nombre visible»: suelta el bloqueo 131037 y adelanta
    // a los leads retenidos (la próxima corrida prueba UN envío; si entrega,
    // salen los demás). Con Meta directo primero se relee el número: si Meta
    // todavía no lo aprobó se dice, sin soltar nada. WATI no expone el estado
    // del nombre, así que ahí se cree al usuario (es una sola prueba).
    if (action === "release_send_block") {
      let acc = await loadActiveWhatsApp(db, user.id);
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      if (acc.provider === "meta") {
        try { acc = await whatsapp.syncMetaAccount(db, acc, { phone: true }); }
        catch (e) { return json({ error: "Meta no respondió: " + whatsapp.humanError(e) }, 502, cors); }
        if (acc.config?.phone_error) return json({ error: "Meta no respondió: " + acc.config.phone_error }, 502, cors);
        const st = String(acc.config?.quality?.name_status ?? "").toUpperCase();
        const approved = (wati.NAME_APPROVED_STATUSES as readonly string[]).includes(st);
        if (!approved) {
          return json({ error: `Meta todavía reporta el nombre visible como ${st || "sin estado"}. Cuando lo apruebe, los envíos se retoman solos.` }, 409, cors);
        }
        // Meta responde 131037 hasta que el número se vuelve a registrar con
        // el nombre ya aprobado: se hace aquí siempre (el usuario lo pidió),
        // haya o no un bloqueo guardado, y se despierta a los retenidos.
        const rr = await whatsapp.reregisterMetaPhone(db, acc, true);
        if (rr.error) return json({ error: "Meta no dejó volver a registrar tu número: " + rr.error }, 502, cors);
        if (acc.config?.send_block?.code) await whatsapp.releaseAccountBlock(db, acc, "user");
        await whatsapp.wakeAccountBlockHolds(db, user.id, "131037");
      } else if (acc.config?.send_block?.code) {
        await whatsapp.releaseAccountBlock(db, acc, "user");
      }
      const { data: row } = await db.from("channel_accounts").select("*").eq("id", acc.id).maybeSingle();
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Tope diario de envíos de WhatsApp (config.daily_cap). null = usar el de
    // cada campaña; 0 = sin tope. campaign-run lo aplica sobre el de la campaña.
    if (action === "set_daily_cap") {
      const acc = await loadActiveWhatsApp(db, user.id);
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      const raw = payload.daily_cap;
      if (raw === null || raw === undefined || raw === "") {
        await patchChannelConfig(db, acc.id, {}, ["daily_cap"]);
      } else {
        const n = Math.floor(Number(raw));
        if (!Number.isFinite(n) || n < 0 || n > 100000) return json({ error: "El tope debe ser un número entre 0 y 100000." }, 400, cors);
        await patchChannelConfig(db, acc.id, { daily_cap: n });
      }
      const { data: row } = await db.from("channel_accounts").select("*").eq("id", acc.id).maybeSingle();
      return json({ account: publicRow(row) }, 200, cors);
    }

    // Estado del webhook. `confirmed: true` = "ya lo pegué en WATI": se cree al
    // usuario (la API no deja listarlos) y queda verificado de verdad cuando
    // llegue el primer callback.
    if (action === "verify_webhook") {
      const acc = await loadAccount("wati");
      if (!acc) return json({ error: "wati_not_connected" }, 428, cors);
      const url = webhookUrlFor(acc.webhook_secret);
      const creds: wati.WatiCreds = { endpoint: acc.config?.endpoint, token: acc.secret };
      let webhook: Json = await ensureWebhook(creds, acc.config?.webhook, url, acc.config?.channel);
      if (payload.confirmed === true && !webhook.registered) {
        webhook = { ...webhook, manual_confirmed_at: new Date().toISOString() };
      }
      const cfg = { ...acc.config, webhook };
      const { data: row, error } = await db
        .from("channel_accounts").update({ config: cfg }).eq("id", acc.id).select("*").single();
      if (error) throw new Error(error.message);
      return json({ account: publicRow(row) }, 200, cors);
    }

    if (action === "connect_dripify" || action === "refresh_dripify") {
      const prev = await loadAccount("dripify");
      let apiKey = clean(payload.api_key, 500);
      if (action === "refresh_dripify") {
        if (!prev) return json({ error: "dripify_not_connected" }, 428, cors);
        apiKey = prev.secret;
      }
      if (!apiKey) return json({ error: "Pega la API key de Dripify (Settings → Integrations → API Key)." }, 400, cors);
      let campaigns: dripify.DripifyCampaign[] = [];
      try {
        campaigns = await dripify.listCampaigns(apiKey);
      } catch (e) {
        return json({ error: dripify.humanError(e) }, 400, cors);
      }
      const webhookSecret = prev?.webhook_secret || randomSecret();
      const webhookUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/dripify-webhook?key=${webhookSecret}`;
      const config = {
        ...(prev?.config ?? {}),
        campaigns,
        campaigns_synced_at: new Date().toISOString(),
        // Dripify no expone crear webhooks por API: el usuario lo pega en la
        // campaña. Se guarda aquí para mostrarlo en la UI.
        webhook: { url: webhookUrl, registered: false, manual: true },
        connected_at: prev?.config?.connected_at ?? new Date().toISOString(),
      };
      const { data: row, error } = await saveSingleAccount(db, user.id, "dripify", {
          config,
          secret: apiKey,
          webhook_secret: webhookSecret,
          status: "connected",
          last_error: null,
        });
      if (error) throw new Error("No se pudo guardar la cuenta: " + error.message);
      return json({ account: publicRow(row) }, 200, cors);
    }

    if (action === "disconnect") {
      const provider = String(payload.provider ?? "");
      if (!["wati", "dripify", "apollo", "meta", "unipile"].includes(provider)) return json({ error: "provider inválido" }, 400, cors);
      // LinkedIn nativo: la cuenta se borra también en Unipile (deja de
      // cobrarse y la sesión de LinkedIn deja de usarse). Si falla, se sigue:
      // sin account_id guardado el motor ya no puede enviar.
      if (provider === "unipile") {
        // Con `account_id`, solo esa cuenta; sin él, todas (antes había una sola).
        const rows = await linkedinRows();
        const want = clean(payload.account_id, 60);
        const targets = rows.filter((r) => r.status !== "disconnected" && (!want || String(r.id) === want));
        if (want && !targets.length) return json({ error: "No encontramos esa cuenta de LinkedIn." }, 404, cors);
        const env = unipile.unipileEnv();
        for (const prev of targets) {
          if (env && prev.secret) { try { await unipile.deleteAccount(env, prev.secret); } catch (e) { console.warn("[channel-connect] unipile delete:", unipile.humanError(e)); } }
          // La fila se conserva: los leads que contactó y sus eventos la nombran.
          const { error } = await db.from("channel_accounts").update({ status: "disconnected", secret: "", last_error: null }).eq("id", prev.id);
          if (error) throw new Error(error.message);
        }
        return json({ ok: true, kept: true, ...linkedinPayload(await linkedinRows()) }, 200, cors);
      }
      // La fila se conserva (status 'disconnected', credencial borrada) para
      // que webhook_secret sobreviva: WATI solo sabe CREAR webhooks (listar o
      // borrar responde 405 y el tenant tiene tope) y Dripify tiene la URL
      // pegada en cada campaña. Borrar la fila rotaba el secreto al
      // reconectar y todo callback llegaba a una clave desconocida:
      // respuestas y recibos perdidos en silencio. Mientras la migración
      // 20260925000001 (que admite ese status) no esté aplicada, se borra
      // como antes.
      const { data: kept, error } = await db.from("channel_accounts")
        .update({ status: "disconnected", secret: "", last_error: null })
        .eq("user_id", user.id).eq("provider", provider).select("id");
      if (error) {
        console.warn("[channel-connect] disconnect: status 'disconnected' no admitido aún, se borra la fila:", error.message);
        const del = await db.from("channel_accounts").delete().eq("user_id", user.id).eq("provider", provider);
        if (del.error) throw new Error(del.error.message);
      }
      return json({ ok: true, kept: !!(kept && kept.length) }, 200, cors);
    }

    return json({ error: "Unknown action" }, 400, cors);
  } catch (err) {
    console.error("[channel-connect]", action, err);
    if (err instanceof unipile.UnipileError) return json({ error: unipile.humanError(err) }, err.status >= 400 && err.status < 500 ? 400 : 502, cors);
    const status = err instanceof wati.WatiError ? (err.status >= 400 && err.status < 500 ? 400 : 502) : 500;
    return json({ error: wati.humanError(err) }, status, cors);
  }
});
