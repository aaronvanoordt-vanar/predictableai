/**
 * _shared/apollo-auth.ts — con qué credencial hablamos con Apollo por usuario.
 *
 * Opción B (2026-09-03): cada cliente conecta SU cuenta de Apollo por OAuth
 * (channel-connect → apollo_auth_url / apollo_connect) y la fila queda en
 * channel_accounts (provider='apollo', secret = JSON de tokens como texto).
 * Si no la conectó, se usa la key compartida de la plataforma (APOLLO_API_KEY),
 * que sigue siendo el fallback de la beta PARA BUSCAR Y ENRIQUECER. Nunca para
 * el canal de Email: ese buzón es de otra cuenta (ver el modo `platform`).
 *
 * Fuentes (leídas el 2026-09-03):
 *  • https://docs.apollo.io/docs/use-oauth-20-authorization-flow-to-access-apollo-user-information-partners
 *      authorize: https://app.apollo.io/#/oauth/authorize?client_id&redirect_uri&response_type=code&scope&state
 *      token:     POST https://app.apollo.io/api/v1/oauth/token (form-urlencoded)
 *                 grant_type=authorization_code|refresh_token, client_id, client_secret,
 *                 code | refresh_token, redirect_uri (opcional)
 *      respuesta: {access_token, token_type:"Bearer", expires_in:2592000 (30 días),
 *                 refresh_token, scope, created_at (unix)}
 *      "Once you use the refresh token to generate a new access and refresh
 *       token, the existing tokens are automatically revoked" → hay que
 *       persistir SIEMPRE el par nuevo.
 *      El token se manda como `Authorization: Bearer <access_token>`.
 *      Los scopes van separados por espacios (URL-encoded) y cada endpoint
 *      tiene el suyo (p. ej. `contacts_search`); `read_user_profile` viene
 *      siempre. Si se omite `scope`, Apollo usa los elegidos al registrar la app.
 *  • https://docs.apollo.io/reference/authentication
 *      API key: header `x-api-key`. OAuth: el token actúa como la persona que
 *      lo otorgó; la key, como el admin más antiguo del workspace.
 *      Verificación: GET /api/v1/users/api_profile.
 *
 * Lo usan apollo-proxy, campaign-run, inbox-send y channel-connect.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.117.1";

// deno-lint-ignore no-explicit-any
type Json = any;

export const APOLLO_API = "https://api.apollo.io/api/v1";
export const APOLLO_OAUTH_AUTHORIZE = "https://app.apollo.io/#/oauth/authorize";
export const APOLLO_OAUTH_TOKEN = "https://app.apollo.io/api/v1/oauth/token";

/**
 * Scopes que pedimos al usuario. Cada uno es el nombre del endpoint tal como
 * lo lista la referencia de Apollo en "Required OAuth scope" (comprobado en
 * create-an-email-draft → emailer_messages_create, send-email-now →
 * emailer_messages_send_now, search-for-outreach-emails →
 * emailer_messages_search, check-email-send-status →
 * emailer_messages_email_send_status, get-a-list-of-email-accounts →
 * email_accounts_list, get-current-user-profile → read_user_profile). Los de
 * búsqueda/enriquecimiento/contactos siguen el mismo patrón
 * (<recurso>_<acción>) y deben estar marcados también al registrar la app en
 * Apollo: un scope pedido aquí que no esté en la app hace fallar el consent.
 */
export const APOLLO_SCOPES = [
  "read_user_profile",
  "mixed_people_api_search",
  "people_match",
  "people_bulk_match",
  "contacts_create",
  "contacts_search",
  "contacts_update",
  "email_accounts_list",
  "emailer_messages_create",
  "emailer_messages_send_now",
  "emailer_messages_search",
  "emailer_messages_email_send_status",
];

// Se refresca si el access token vence en menos de esto.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export interface ApolloTokens {
  access_token: string;
  refresh_token: string;
  /** ISO 8601 */
  expires_at: string;
  scope?: string;
}

export interface ApolloEmailAccount { id: string; email: string; default: boolean; active?: boolean; }

export interface ApolloAuth {
  headers: Record<string, string>;
  /**
   * De quién es la credencial:
   *  • oauth    → token del usuario (app de partner de Apollo)
   *  • user_key → master API key que el usuario pegó (como WATI/Dripify)
   *  • platform → APOLLO_API_KEY compartida de la beta: OTRA cuenta de Apollo,
   *               con sus propias listas y contactos. Nada de lo que el usuario
   *               ve en su Apollo existe aquí. Solo vale para buscar y
   *               enriquecer: apollo-proxy rechaza los endpoints de correo y
   *               ni campaign-run ni inbox-send envían con ella (sería mandar
   *               el email desde el buzón de otra persona).
   */
  mode: "oauth" | "user_key" | "platform";
  /** Email del usuario de Apollo (en modo oauth y user_key). */
  accountEmail?: string;
  /** Cuentas remitentes conocidas (de channel_accounts.config). */
  emailAccounts?: ApolloEmailAccount[];
}

export class ApolloError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function oauthCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = (Deno.env.get("APOLLO_OAUTH_CLIENT_ID") ?? "").trim();
  const clientSecret = (Deno.env.get("APOLLO_OAUTH_CLIENT_SECRET") ?? "").trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** ¿Está registrada la app OAuth? (la UI decide si ofrece "Conectar" o el modo plataforma) */
export function oauthAvailable(): boolean {
  return oauthCredentials() !== null;
}

export function platformKey(): string {
  // Trim: una vez un salto de línea al final del secret hizo que Apollo
  // rechazara todas las llamadas.
  return (Deno.env.get("APOLLO_API_KEY") ?? "").trim();
}

/** Arma la URL de consentimiento. El path lleva `#`, así que no sirve `new URL().searchParams`. */
export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: APOLLO_SCOPES.join(" "),
    state,
  });
  return `${APOLLO_OAUTH_AUTHORIZE}?${q.toString()}`;
}

function tokensFromResponse(data: Json): ApolloTokens {
  const access = String(data?.access_token ?? "");
  const refresh = String(data?.refresh_token ?? "");
  if (!access || !refresh) throw new ApolloError("Apollo no devolvió los tokens de acceso.", 502);
  const created = Number(data?.created_at) > 0 ? Number(data.created_at) : Math.floor(Date.now() / 1000);
  const ttl = Number(data?.expires_in) > 0 ? Number(data.expires_in) : 30 * 24 * 60 * 60;
  return {
    access_token: access,
    refresh_token: refresh,
    expires_at: new Date((created + ttl) * 1000).toISOString(),
    scope: data?.scope ? String(data.scope) : undefined,
  };
}

async function tokenRequest(form: Record<string, string>): Promise<ApolloTokens> {
  const creds = oauthCredentials();
  if (!creds) throw new ApolloError("apollo_oauth_not_configured", 503);
  const res = await fetch(APOLLO_OAUTH_TOKEN, {
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, ...form }),
  });
  const text = await res.text();
  let data: Json = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    console.error(`[apollo-auth] token ${form.grant_type} ${res.status}: ${text.slice(0, 300)}`);
    const detail = data?.error_description || data?.error || data?.message || `HTTP ${res.status}`;
    throw new ApolloError("Apollo rechazó la autorización: " + String(detail).slice(0, 200), res.status >= 500 ? 502 : 400);
  }
  return tokensFromResponse(data);
}

/** grant_type=authorization_code */
export function exchangeCode(code: string, redirectUri: string): Promise<ApolloTokens> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
}

/** grant_type=refresh_token — revoca el par anterior: persiste el resultado siempre. */
export function refreshTokens(refreshToken: string): Promise<ApolloTokens> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

export function parseTokens(secret: unknown): ApolloTokens | null {
  if (!secret) return null;
  try {
    const t = typeof secret === "string" ? JSON.parse(secret) : secret;
    if (!t?.access_token || !t?.refresh_token) return null;
    return { access_token: String(t.access_token), refresh_token: String(t.refresh_token), expires_at: String(t.expires_at ?? ""), scope: t.scope };
  } catch {
    return null;
  }
}

export function bearer(accessToken: string): Record<string, string> {
  return { Authorization: "Bearer " + accessToken };
}

/**
 * El buzón que el usuario eligió como predeterminado (config.default_email_account_id)
 * manda sobre la marca `default` de Apollo. Si el id ya no está en la lista
 * (buzón desconectado en Apollo) se ignora y vale la marca de Apollo.
 */
export function withPreferredDefault(list: ApolloEmailAccount[], preferredId: unknown): ApolloEmailAccount[] {
  const id = preferredId ? String(preferredId) : "";
  if (!id || !list.some((a) => a.id === id)) return list;
  return list.map((a) => ({ ...a, default: a.id === id }));
}

export function emailAccountsFromConfig(config: Json): ApolloEmailAccount[] {
  const list = Array.isArray(config?.email_accounts) ? config.email_accounts : [];
  return withPreferredDefault(
    list
      .filter((a: Json) => a?.id && a?.email)
      .map((a: Json) => ({ id: String(a.id), email: String(a.email), default: a.default === true, active: a.active !== false })),
    config?.default_email_account_id,
  );
}

/**
 * Resuelve la credencial de Apollo del usuario:
 *  1. channel_accounts (provider='apollo', status='connected') → Bearer del
 *     usuario, refrescado si vence en < 5 min (persistiendo el par nuevo).
 *     Si el refresh falla, la fila pasa a status='error' con last_error y se
 *     cae a la plataforma (el usuario verá "Reconectar" en Campañas).
 *  2. APOLLO_API_KEY → x-api-key (modo plataforma, beta).
 * Lanza ApolloError(503) si no hay ninguna de las dos.
 */
export async function resolveApolloAuth(svc: SupabaseClient, userId: string): Promise<ApolloAuth> {
  const { data: row } = await svc
    .from("channel_accounts")
    .select("id, config, secret, status")
    .eq("user_id", userId)
    .eq("provider", "apollo")
    .eq("status", "connected")
    .maybeSingle();

  // Master API key pegada por el usuario (channel-connect → apollo_connect_key).
  // Va antes que el camino OAuth porque su `secret` es la key en crudo, no un
  // JSON de tokens: parseTokens() daría null y caería a la plataforma.
  if (row && row.config?.auth_mode === "api_key") {
    const userKey = typeof row.secret === "string" ? row.secret.trim() : "";
    if (userKey) {
      return {
        headers: { "x-api-key": userKey },
        mode: "user_key",
        accountEmail: row.config?.email ? String(row.config.email) : undefined,
        emailAccounts: emailAccountsFromConfig(row.config),
      };
    }
  }

  if (row) {
    let tokens = parseTokens(row.secret);
    if (tokens) {
      const exp = Date.parse(tokens.expires_at || "");
      const stale = !Number.isFinite(exp) || exp - Date.now() < REFRESH_SKEW_MS;
      if (stale) {
        try {
          const fresh = await refreshTokens(tokens.refresh_token);
          const { error } = await svc.from("channel_accounts")
            .update({ secret: JSON.stringify(fresh), last_error: null })
            .eq("id", row.id);
          if (error) console.error("[apollo-auth] persist refresh:", error.message);
          tokens = fresh;
        } catch (e) {
          // Dos procesos refrescando a la vez: el segundo usa un refresh
          // token ya revocado. Antes de marcar error, releer por si otro
          // ya guardó el par nuevo.
          const { data: again } = await svc.from("channel_accounts").select("secret").eq("id", row.id).maybeSingle();
          const latest = parseTokens(again?.secret);
          if (latest && latest.access_token !== tokens.access_token && Date.parse(latest.expires_at) - Date.now() > 0) {
            tokens = latest;
          } else {
            const msg = "No se pudo renovar el acceso a Apollo: " + ((e as Error)?.message ?? String(e)).slice(0, 200) + " Reconecta tu cuenta.";
            console.warn("[apollo-auth]", userId, msg);
            await svc.from("channel_accounts").update({ status: "error", last_error: msg }).eq("id", row.id);
            tokens = null;
          }
        }
      }
    }
    if (tokens) {
      return {
        headers: bearer(tokens.access_token),
        mode: "oauth",
        accountEmail: row.config?.email ? String(row.config.email) : undefined,
        emailAccounts: emailAccountsFromConfig(row.config),
      };
    }
  }

  const key = platformKey();
  if (!key) throw new ApolloError("apollo_unavailable", 503);
  return { headers: { "x-api-key": key }, mode: "platform" };
}

/**
 * ¿Funciona la key de Apollo de la plataforma? (2026-12-09, pedido del dueño)
 * Todas las cuentas buscan y enriquecen con ella por defecto («datos
 * integrados»): si falta o Apollo la rechaza, el enriquecimiento falla fila
 * por fila sin que nadie lo note. La UI lo usa para avisar en rojo y frenar
 * «Enriquecer» antes de encolar.
 *   ok: true  → la key existe y Apollo la aceptó.
 *   ok: false → falta (missing) o Apollo la rechazó (rejected: 401/403).
 *   ok: null  → no se pudo comprobar (Apollo saturado o caído): no se bloquea.
 */
export interface PlatformApolloHealth {
  available: boolean;
  ok: boolean | null;
  reason?: "missing" | "rejected" | "unreachable";
  checked_at: string;
}

/** Veredicto puro a partir de si hay key y del status HTTP de /users/api_profile (null = sin respuesta). */
export function classifyPlatformHealth(hasKey: boolean, status: number | null, now = new Date()): PlatformApolloHealth {
  const checked_at = now.toISOString();
  if (!hasKey) return { available: false, ok: false, reason: "missing", checked_at };
  if (status !== null && status >= 200 && status < 300) return { available: true, ok: true, checked_at };
  if (status === 401 || status === 403) return { available: true, ok: false, reason: "rejected", checked_at };
  return { available: true, ok: null, reason: "unreachable", checked_at };
}

let platformHealthCache: { at: number; value: PlatformApolloHealth } | null = null;
const HEALTH_TTL_OK_MS = 10 * 60 * 1000;
const HEALTH_TTL_BAD_MS = 2 * 60 * 1000;

/** Comprueba la key de la plataforma con GET /users/api_profile (no gasta créditos). Cache por instancia. */
export async function platformApolloHealth(force = false): Promise<PlatformApolloHealth> {
  const c = platformHealthCache;
  if (!force && c && Date.now() - c.at < (c.value.ok ? HEALTH_TTL_OK_MS : HEALTH_TTL_BAD_MS)) return c.value;
  const key = platformKey();
  let status: number | null = null;
  if (key) {
    try {
      const res = await fetch(APOLLO_API + "/users/api_profile", {
        headers: { "x-api-key": key, Accept: "application/json", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(8_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch (e) {
      console.warn("[apollo-auth] platform health:", (e as Error).message);
    }
  }
  const value = classifyPlatformHealth(!!key, status);
  if (value.ok === false) console.error(`[apollo-auth] APOLLO_API_KEY no sirve (${value.reason}${status ? ", HTTP " + status : ""})`);
  platformHealthCache = { at: Date.now(), value };
  return value;
}

/** Ante un 401/403 de Apollo con la key de la plataforma: que la próxima consulta lo vuelva a medir. */
export function forgetPlatformHealth(): void {
  platformHealthCache = null;
}

/**
 * Llamada genérica a la API de Apollo. Devuelve el JSON parseado; lanza
 * ApolloError con el status upstream si no es 2xx.
 */
export async function apolloCall(
  auth: ApolloAuth | Record<string, string>,
  method: "GET" | "POST" | "PUT" | "DELETE",
  endpoint: string,
  body?: Json,
): Promise<Json> {
  const headers: Record<string, string> = "headers" in auth && typeof (auth as ApolloAuth).headers === "object"
    ? { ...(auth as ApolloAuth).headers }
    : { ...(auth as Record<string, string>) };
  headers["Cache-Control"] = "no-cache";
  headers["Accept"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined && (method === "POST" || method === "PUT")) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body ?? {});
  }
  init.signal = AbortSignal.timeout(60_000);
  const res = await fetch(APOLLO_API + endpoint, init);
  const text = await res.text();
  let data: Json = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const detail = data?.error || data?.message || data?.error_message || `HTTP ${res.status}`;
    throw new ApolloError("Apollo: " + String(detail).slice(0, 300), res.status);
  }
  return data;
}

/** GET /users/api_profile — quién es el dueño del token. */
export async function fetchProfile(headers: Record<string, string>): Promise<{ id: string; email: string; name: string }> {
  const data = await apolloCall(headers, "GET", "/users/api_profile");
  const u = data?.user ?? data ?? {};
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || String(u.name ?? "");
  return { id: String(u.id ?? ""), email: String(u.email ?? ""), name };
}

/** GET /email_accounts — cuentas remitentes del usuario. */
export async function fetchEmailAccounts(headers: Record<string, string>): Promise<ApolloEmailAccount[]> {
  const data = await apolloCall(headers, "GET", "/email_accounts");
  const list = Array.isArray(data?.email_accounts) ? data.email_accounts : [];
  return list
    .filter((a: Json) => a?.id && a?.email)
    .map((a: Json) => ({ id: String(a.id), email: String(a.email), default: a.default === true, active: a.active !== false }));
}

/** Cuenta remitente por defecto: la marcada `default`, si no la primera activa. */
export function defaultEmailAccount(list: ApolloEmailAccount[] | undefined): ApolloEmailAccount | null {
  if (!list || !list.length) return null;
  return list.find((a) => a.default && a.active !== false) ?? list.find((a) => a.active !== false) ?? list[0] ?? null;
}

export function humanError(err: unknown): string {
  if (err instanceof ApolloError) return err.message;
  return (err as Error)?.message ?? String(err);
}
