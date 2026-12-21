/**
 * _shared/wati.ts — cliente mínimo de la API de WATI (WhatsApp Business).
 *
 * Único sitio que sabe hablar con WATI. Lo usan channel-connect (validar la
 * credencial, crear las plantillas de saludo, registrar el webhook),
 * campaign-run (enviar plantillas y mensajes de sesión) y omni-send (envíos
 * manuales desde la bandeja).
 *
 * Documentación leída el 2026-09-01 (docs.wati.io):
 *  • Auth: `Authorization: Bearer <token>` — token generado en WATI →
 *    Connector → API con scopes contacts:*, messagetemplate:*, etc.
 *  • Base: `https://live-mt-server.wati.io/<tenant_id>` (cada cuenta tiene
 *    la suya; se copia tal cual de la página "API Docs" de WATI).
 *  • v3 (recomendada): /api/ext/v3/… — plantillas, contactos, conversaciones.
 *  • v1 (legacy) sigue siendo la única con "Create a template"
 *    (POST /api/v1/whatsApp/templates) y "Create webhooks"
 *    (POST /api/v2/webhookEndpoints).
 *  • Un 200 al enviar significa "aceptado por WATI", no entregado: el estado
 *    real llega por webhook (sentMessageDELIVERED/READ/REPLIED,
 *    templateMessageFailed), enlazado por `local_message_id`.
 *  • Límites (plan Growth): sendTemplateMessages 30 / 10 s; getMessages
 *    10 / 10 s (WATI recomienda webhooks en vez de polling).
 *
 * Superficie real de la API, comprobada contra live-mt-server.wati.io el
 * 2026-09-14 (un 405 sin token prueba que la ruta existe pero el método no):
 *  • Webhooks: `/api/v2/webhookEndpoints` SOLO acepta POST. GET, PUT y DELETE
 *    responden 405. O sea: **no se pueden listar, editar ni borrar webhooks
 *    por API**, solo crearlos, y el tenant tiene un tope ("Number of Webhooks
 *    exceed limitation"). Con el tope lleno, reintentar el POST siempre falla
 *    aunque el webhook correcto ya esté puesto a mano. La única prueba de que
 *    funciona es que WATI nos llame: wati-webhook sella
 *    `config.webhook.last_received_at`.
 *  • Plantillas: crear con POST /api/v1/whatsApp/templates y borrar con
 *    DELETE /api/v1/whatsApp/templates/{wabaId}/{name}[/{language}]. El
 *    catálogo completo (con el estado de revisión de Meta) sale de
 *    GET /api/ext/v3/messageTemplates. Meta NO permite reutilizar el nombre
 *    de una plantilla borrada: recrear exige un nombre nuevo.
 */

// deno-lint-ignore no-explicit-any
export type Json = any;

export interface WatiCreds {
  endpoint: string; // https://live-mt-server.wati.io/123456
  token: string;
}

export class WatiError extends Error {
  status: number;
  body: Json;
  constructor(message: string, status: number, body?: Json) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** Normaliza la URL que el usuario copia de WATI (con o sin /api/…, con o sin barra final). */
export function normalizeEndpoint(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) throw new WatiError("Pega la URL del API endpoint de WATI.", 400);
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u: URL;
  try { u = new URL(s); } catch { throw new WatiError("La URL del API endpoint de WATI no es válida.", 400); }
  if (u.protocol !== "https:" || !/\.wati\.io$/i.test(u.hostname)) {
    throw new WatiError("El API endpoint debe ser una URL https de wati.io (p. ej. https://live-mt-server.wati.io/123456).", 400);
  }
  // Quitar cualquier cola /api/... que venga pegada de un ejemplo de la doc.
  const path = u.pathname.replace(/\/api\/.*$/i, "").replace(/\/+$/, "");
  // Sin tenant id la API responde 404 en plantillas y webhooks aunque algún
  // endpoint conteste: se rechaza aquí para que la conexión no quede a medias.
  if (!/^\/[A-Za-z0-9_-]+$/.test(path)) {
    throw new WatiError("Falta el tenant id en la URL: en WATI abre la pestaña \"API Docs\" y copia el API endpoint completo, p. ej. https://live-mt-server.wati.io/123456.", 400);
  }
  return `${u.origin}${path}`;
}

export function digits(phone: unknown): string {
  let d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  return d;
}

/**
 * Clave de un número para reconocer al mismo contacto. WhatsApp (y WATI en el
 * waId) escribe los celulares de México como 521 + 10 dígitos y los de
 * Argentina como 549 + 10, mientras Apollo y las listas los guardan como
 * 52 + 10 / 54 + 10. Sin esto la respuesta de un lead entraba a la bandeja
 * sin lead, con el nombre del perfil de WhatsApp y separada de los mensajes
 * que la campaña le había mandado (2026-10-06). Espejo: `waKey` en js/campaigns.js.
 */
export function phoneKey(phone: unknown): string {
  const d = digits(phone);
  if (/^521\d{10}$/.test(d) || /^549\d{10}$/.test(d)) return d.slice(0, 2) + d.slice(3);
  return d;
}

/** Formas en que el mismo número puede estar guardado en `inbox_messages.contact_ref`. */
export function phoneVariants(phone: unknown): string[] {
  const d = digits(phone);
  const k = phoneKey(d);
  const out = new Set([d, k].filter(Boolean));
  if (/^52\d{10}$/.test(k)) out.add("521" + k.slice(2));
  if (/^54\d{10}$/.test(k)) out.add("549" + k.slice(2));
  return [...out];
}

/**
 * Forma de las URLs, comprobada contra el tenant real el 2026-09-01:
 *   • v3  (/api/ext/v3/…)  cuelga del ORIGEN, sin tenant: el token ya lo
 *     identifica. Con el tenant en el path responde 404.
 *   • v1 y v2 (/api/v1/…, /api/v2/…) exigen el tenant en el path
 *     (https://live-mt-server.wati.io/<tenant>/api/v1/…); sin él, 404.
 */
function baseFor(creds: WatiCreds, path: string): string {
  if (/^\/api\/ext\/v3\//i.test(path)) return new URL(creds.endpoint).origin;
  return creds.endpoint;
}

async function call(creds: WatiCreds, method: string, path: string, body?: Json): Promise<Json> {
  const res = await fetch(`${baseFor(creds, path)}${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    headers: {
      "Authorization": `Bearer ${creds.token}`,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: Json = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const msg = data?.message || data?.error || data?.info || `WATI respondió ${res.status}`;
    // "Message Sent Failed" a secas no dice nada: el motivo real (código de Meta)
    // viene en otro campo del cuerpo y antes se perdía.
    const detail = errorDetail(data);
    const full = detail && !String(msg).includes(detail) ? `${msg} — ${detail}` : String(msg);
    throw new WatiError(full.slice(0, 400), res.status, data);
  }
  return data;
}

/** Texto útil dentro del cuerpo de error de WATI/Meta (varía según el endpoint). */
export function errorDetail(body: Json): string {
  if (!body || typeof body !== "object") return "";
  const parts: string[] = [];
  const push = (v: unknown) => {
    if (v == null || v === "") return;
    if (Array.isArray(v)) { v.forEach(push); return; }
    if (typeof v === "object") {
      const o = v as Json;
      push(o.message ?? o.error_user_msg ?? o.title ?? o.details);
      if (o.code != null) parts.push(`(#${o.code})`);
      return;
    }
    parts.push(String(v));
  };
  for (const k of ["errors", "error_details", "details", "detail", "reason", "error_message", "error_code", "code", "result", "info"]) {
    if (k in body && body[k] !== body.message) push(body[k]);
  }
  return [...new Set(parts)].join(" ").trim();
}

/** Códigos de Meta (Cloud API) que aparecen en las fallas de envío de WATI → causa y arreglo. */
export function metaErrorHint(text: unknown): string | null {
  const s = String(text ?? "");
  const has = (c: string) => new RegExp(`(^|\\D)${c}(\\D|$)`).test(s);
  if (has("131047") || /re-?engagement|more than 24 hours/i.test(s)) return "La ventana de 24 h de WhatsApp ya se cerró: envía una plantilla aprobada para reabrir la conversación.";
  if (has("131049") || /restricted it for higher quality|healthy ecosystem/i.test(s)) return "Meta decidió no entregar este mensaje para cuidar la experiencia del usuario (131049): suele pasar con plantillas de marketing a un número que no ha interactuado recientemente. Reintenta en unos días o espera a que el lead escriba para responderle con texto libre.";
  if (has("131026") || /undeliverable|not a whatsapp|not registered/i.test(s)) return "Ese número no puede recibir el mensaje (no tiene WhatsApp, te bloqueó o no aceptó los términos). Revisa el teléfono del lead.";
  if (has("131037")) return accountBlockMessage("131037");
  if (has("131048") || has("131056") || has("130429")) return "Meta limitó los envíos de tu número por volumen o por reportes de spam. Espera unos minutos/horas antes de reintentar.";
  if (has("131049")) return "Meta decidió no entregar este mensaje para cuidar la experiencia del usuario. Reintenta más tarde o con una plantilla.";
  if (has("131030")) return "El número del lead no está en la lista permitida de tu cuenta (modo de prueba de WhatsApp).";
  if (has("131042") || /payment|billing/i.test(s)) return "Hay un problema de pago en tu cuenta de WhatsApp Business (Meta). Revisa la facturación en WhatsApp Manager.";
  if (has("131031") || has("131045") || /account (has been )?(locked|restricted)|not registered/i.test(s)) return "Tu número de WhatsApp está restringido o sin registrar en Meta. Revisa WhatsApp Manager.";
  if (/invalid parameter/i.test(s)) return "Meta rechazó algún dato de la plantilla. Lo más común: una variable al inicio o al final del texto, dos variables pegadas, o demasiadas variables para un texto tan corto. Revisa el texto y vuelve a intentar.";
  if (/invalid.*(phone|number|target)|phone.*invalid/i.test(s)) return "El teléfono del lead no tiene un formato válido (usa el código de país, solo dígitos).";
  return null;
}

// ── Cuenta / canales ────────────────────────────────────────────────────────

export interface WatiChannel { id: string; name: string; channel: string; }

/**
 * Valida el token: lista los canales del tenant. OJO: en un tenant con un
 * solo número WATI devuelve un canal llamado "Default" sin id, y ese nombre
 * NO sirve como parámetro `channel` (responde "Channel not found"). El
 * identificador utilizable es el número, que da listPhoneNumbers.
 */
export async function listChannels(creds: WatiCreds): Promise<WatiChannel[]> {
  const data = await call(creds, "GET", "/api/ext/v3/channels?page_number=1&page_size=50");
  const list = Array.isArray(data?.channels) ? data.channels : [];
  return list.map((c: Json) => ({ id: String(c.id ?? ""), name: String(c.name ?? ""), channel: String(c.channel ?? "") }));
}

export interface WatiPhoneNumber { phone: string; wabaId: string; channelName: string; enabled: boolean; }

/** GET /api/v2/whatsapp/phoneNumbers — los números reales del tenant (con tenant en el path). */
export async function listPhoneNumbers(creds: WatiCreds): Promise<WatiPhoneNumber[]> {
  const data = await call(creds, "GET", "/api/v2/whatsapp/phoneNumbers");
  const list = Array.isArray(data) ? data : (Array.isArray(data?.result) ? data.result : []);
  return list
    .map((p: Json) => ({
      phone: digits(p.phoneNumber),
      wabaId: String(p.wabaId ?? ""),
      channelName: String(p.channelName ?? ""),
      enabled: p.enabled !== false,
    }))
    .filter((p: WatiPhoneNumber) => p.phone.length >= 8);
}

// ── Plantillas ──────────────────────────────────────────────────────────────

export interface WatiTemplateButton { type: string; text: string; }

export interface WatiTemplate {
  id: string;
  name: string;
  status: string;
  category: string;
  sub_category: string;
  language: string;
  body: string;
  footer: string;
  quality: string;
  last_modified: string | null;
  buttons: WatiTemplateButton[];
  custom_params: { name: string; value: string }[];
}

/**
 * Estados de plantilla de los que Meta no vuelve: DELETED / PENDING_DELETION
 * (el usuario la borró en WATI), REJECTED, PAUSED, DISABLED, ARCHIVED, ERROR.
 * No sirve esperarlos —el motor omite el paso y el lead sigue con los otros
 * canales— y tampoco se puede reusar el nombre: Meta lo bloquea 30 días tras
 * borrar una plantilla, así que la ranura pasa a la revisión siguiente.
 * LIMIT_EXCEEDED no entra: esa sí se rehabilita sola, se espera.
 * Espejo de la misma regex en js/campaigns.js y js/campaign-builder.js.
 */
export const TEMPLATE_DEAD = /reject|error|paused|disabled|delet|archiv/i;

export function isTemplateDead(status: string | null | undefined): boolean {
  return TEMPLATE_DEAD.test(String(status ?? ""));
}

export function isTemplateApproved(status: string | null | undefined): boolean {
  return /approved/i.test(String(status ?? ""));
}

/**
 * Errores de entrega que no son del lead sino de la CUENTA: Meta rechaza todo
 * envío hasta que el usuario arregle algo allá. Hoy: 131037, el nombre visible
 * del número sin aprobar (pasa con los números que entrega WATI mientras Meta
 * revisa el nombre). Dar el paso por fallido quemaba el saludo de cada lead
 * (2026-09-23: 40 de 100 leads de una campaña); se retiene y se reintenta.
 */
export const ACCOUNT_BLOCK_CODES = ["131037"] as const;
/** Cada cuánto se vuelve a probar un envío retenido por un bloqueo de cuenta. */
export const ACCOUNT_BLOCK_RETRY_MS = 6 * 60 * 60 * 1000;

/** Código de bloqueo de cuenta presente en el detalle de una falla, o null. */
export function accountBlockCode(detail: unknown): string | null {
  const text = String(detail ?? "");
  return ACCOUNT_BLOCK_CODES.find((c) => new RegExp(`(^|\\D)${c}(\\D|$)`).test(text)) ?? null;
}

/** Motivo en lenguaje del usuario para un bloqueo de cuenta. */
export function accountBlockMessage(code: string): string {
  if (code === "131037") {
    return "Meta aún no aprueba el nombre visible de tu número de WhatsApp (131037): WhatsApp Manager → Números de teléfono. El saludo sale solo cuando lo aprueben.";
  }
  return `Meta está bloqueando los envíos de tu número de WhatsApp (${code}).`;
}

/** `name_status` de Meta con el que el número ya puede enviar. */
export const NAME_APPROVED_STATUSES = ["APPROVED", "AVAILABLE_WITHOUT_REVIEW"] as const;

/**
 * ¿La aprobación del nombre visible levanta el bloqueo 131037? (pura: deno test)
 * Sí cuando el bloqueo guardado es 131037, todavía no se soltó por esta vía y
 * la última lectura de Meta (`config.quality.name_status`, GET del número o
 * webhook `phone_number_name_update`) dice que el nombre está aprobado.
 * Antes el bloqueo solo lo levantaba un recibo de entrega, y la prueba de un
 * envío cada 6 h dejaba a todos los leads retenidos horas después de que Meta
 * ya había aprobado el nombre (2026-12-21).
 */
export function nameApprovalReleasesBlock(config: Json): boolean {
  const b = config?.send_block;
  if (String(b?.code ?? "") !== "131037" || b?.released) return false;
  const st = String(config?.quality?.name_status ?? "").toUpperCase();
  return (NAME_APPROVED_STATUSES as readonly string[]).includes(st);
}

/**
 * El bloqueo ya soltado: vence su plazo para que la próxima corrida de
 * campaign-run pruebe UN envío de inmediato (si entrega, el recibo lo borra y
 * salen los demás; si Meta vuelve a responder 131037, el recibo sella uno
 * nuevo). Pura: deno test.
 */
export function releasedAccountBlock(block: Json, reason: string, now: Date): Json {
  return {
    ...(block ?? {}),
    at: new Date(now.getTime() - ACCOUNT_BLOCK_RETRY_MS).toISOString(),
    released: reason,
    released_at: now.toISOString(),
  };
}

/** Motivo mientras se prueba el envío que confirma que Meta ya acepta el número. */
export const ACCOUNT_BLOCK_PROBING_MESSAGE =
  "Meta ya aprobó el nombre visible de tu número: se está probando un envío y, en cuanto se entregue, este lead sale solo.";

/**
 * Bloqueo vigente guardado en `channel_accounts.config.send_block` (lo sella
 * wati-webhook al recibir la falla). Vigente = de hace menos de
 * ACCOUNT_BLOCK_RETRY_MS: pasado ese plazo se vuelve a probar un envío.
 */
export function activeAccountBlock(config: Json, now: Date): { code: string; at: string } | null {
  const b = config?.send_block;
  if (!b?.code || !b?.at) return null;
  const at = new Date(b.at).getTime();
  if (!Number.isFinite(at) || now.getTime() - at >= ACCOUNT_BLOCK_RETRY_MS) return null;
  return { code: String(b.code), at: String(b.at) };
}

/**
 * Fallas de entrega que son de la PLANTILLA, no del lead: Meta rechaza el
 * envío aunque el catálogo de WATI la muestre APPROVED (2026-10-06:
 * "saludo_botmakervanar" respondía #132001 "Template name does not exist in
 * the translation" a 62 leads de dos campañas). El lead no tiene la culpa:
 * se devuelve al paso que falló y espera a que el usuario elija otra
 * plantilla (o a que Meta la publique), en vez de seguir con el
 * "recordatorio" de un saludo que nunca recibió.
 *  132000 número de variables · 132001 no existe en ese idioma · 132005 texto
 *  demasiado largo · 132007 viola políticas · 132012 formato de variable ·
 *  132015 pausada · 132016 deshabilitada.
 */
export const TEMPLATE_FAULT_CODES = ["132000", "132001", "132005", "132007", "132012", "132015", "132016"] as const;
/** Cuánto vale la marca de plantilla que falla: pasado el plazo, UN lead la vuelve a probar. */
export const TEMPLATE_FAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Código de falla de plantilla presente en el detalle de una falla, o null. */
export function templateFaultCode(detail: unknown): string | null {
  const text = String(detail ?? "");
  return TEMPLATE_FAULT_CODES.find((c) => new RegExp(`(^|\\D)${c}(\\D|$)`).test(text)) ?? null;
}

/** Motivo en lenguaje del usuario para un lead retenido por una plantilla que Meta rechaza. */
export function templateFaultMessage(name: string | null, code: string): string {
  const tpl = name ? `La plantilla "${name}"` : "La plantilla de este paso";
  return `${tpl} falla en Meta (#${code}) aunque el catálogo la muestre aprobada: el WhatsApp no llegó. ` +
    "Edita la campaña, elige otra plantilla aprobada para este paso y pulsa «Reintentar retenidos».";
}

/**
 * Marca vigente de una plantilla que Meta rechazó (`config.template_faults`,
 * la sella el recibo de falla). Vigente = de hace menos de
 * TEMPLATE_FAULT_TTL_MS: mientras tanto el motor no la vuelve a mandar.
 */
export function activeTemplateFault(config: Json, name: string, now: Date): { code: string; at: string } | null {
  const f = config?.template_faults?.[name];
  if (!f?.code || !f?.at) return null;
  const at = new Date(f.at).getTime();
  if (!Number.isFinite(at) || now.getTime() - at >= TEMPLATE_FAULT_TTL_MS) return null;
  return { code: String(f.code), at: String(f.at) };
}

/** Nombre de una ranura en su revisión N: la 1 es el nombre base. */
export function revisionName(base: string, rev: number): string {
  return rev <= 1 ? base : `${base}_r${rev}`;
}

/** Revisión a la que corresponde `name` dentro de la ranura `base`, o null. */
export function revisionOf(base: string, name: string): number | null {
  if (name === base) return 1;
  const m = /^(.*)_r(\d+)$/.exec(name);
  return m && m[1] === base ? Number(m[2]) : null;
}

export async function listTemplates(creds: WatiCreds, channel?: string): Promise<WatiTemplate[]> {
  const out: WatiTemplate[] = [];
  for (let page = 1; page <= 10; page++) {
    const q = `page_number=${page}&page_size=100` + (channel ? `&channel=${encodeURIComponent(channel)}` : "");
    const data = await call(creds, "GET", `/api/ext/v3/messageTemplates?${q}`);
    const list = Array.isArray(data?.templates) ? data.templates : [];
    for (const t of list) {
      out.push({
        id: String(t.id ?? ""),
        name: String(t.name ?? ""),
        status: String(t.status ?? "").toUpperCase(),
        category: String(t.category ?? ""),
        sub_category: String(t.sub_category ?? ""),
        // `language_option.value` es el código real ("es", "en_US");
        // `.key` es la etiqueta legible. El borrado exige el código.
        language: String(t.language_option?.value ?? t.language ?? t.language_option?.key ?? ""),
        body: String(t.body_original ?? t.body ?? ""),
        footer: String(t.footer ?? ""),
        quality: String(t.quality ?? ""),
        last_modified: t.last_modified ? String(t.last_modified) : null,
        buttons: Array.isArray(t.buttons)
          ? t.buttons.map((b: Json) => ({
            type: String(b?.type ?? b?.parameter?.urlType ?? "quick_reply"),
            text: String(b?.text ?? b?.parameter?.text ?? ""),
          })).filter((b: WatiTemplateButton) => b.text)
          : [],
        custom_params: Array.isArray(t.custom_params) ? t.custom_params : [],
      });
    }
    const total = Number(data?.total ?? 0);
    if (!list.length || out.length >= total) break;
  }
  return out;
}

export interface CreateTemplateInput {
  name: string;          // minúsculas, snake_case, único por WABA + idioma
  language: string;      // 'es'
  body: string;          // con variables {{name}}
  exampleParams: Record<string, string>;
  quickReplies: string[]; // ≤ 3 botones de respuesta rápida
  category?: "MARKETING" | "UTILITY";
  footer?: string;
}

/** POST /api/v1/whatsApp/templates — la envía a revisión de Meta. */
export async function createTemplate(creds: WatiCreds, input: CreateTemplateInput): Promise<{ id: string; status: string }> {
  const payload = {
    type: "template",
    category: input.category ?? "MARKETING",
    subCategory: "STANDARD",
    buttonsType: input.quickReplies.length ? "quick_reply" : "NONE",
    buttons: input.quickReplies.map((text) => ({
      type: "quick_reply",
      parameter: { text, urlType: "none" },
    })),
    footer: input.footer ?? "",
    elementName: input.name,
    language: input.language,
    header: { type: "none", link: "", mediaFromPC: "", mediaHeaderId: "" },
    body: input.body,
    customParams: Object.entries(input.exampleParams).map(([paramName, paramValue]) => ({ paramName, paramValue })),
    creationMethod: 0,
  };
  const data = await call(creds, "POST", "/api/v1/whatsApp/templates", payload);
  if (data?.ok === false) {
    throw new WatiError(String(data?.message || data?.error || "WATI rechazó la plantilla").slice(0, 300), 400, data);
  }
  const r = data?.result ?? data ?? {};
  // `status` es un objeto ({newStatus, feedback, …}); el estado legible se
  // lee después con listTemplates. Recién creada está pendiente de Meta.
  const status = typeof r.status === "string" ? r.status.toUpperCase() : "PENDING";
  return { id: String(r.id ?? ""), status };
}

/**
 * DELETE /api/v1/whatsApp/templates/{wabaId}/{name}[/{language}]
 *
 * Sin `language` borra la plantilla en TODOS los idiomas. Meta no libera el
 * nombre: una plantilla borrada no se puede volver a crear con el mismo
 * nombre, por eso las de saludo se recrean con un sufijo de revisión.
 */
export async function deleteTemplate(creds: WatiCreds, wabaId: string, name: string, language?: string): Promise<void> {
  const waba = String(wabaId ?? "").trim();
  if (!waba) throw new WatiError("Falta el WABA id de tu número de WhatsApp: pulsa \"Sincronizar\" en Campañas → WhatsApp y vuelve a intentarlo.", 400);
  const path = `/api/v1/whatsApp/templates/${encodeURIComponent(waba)}/${encodeURIComponent(name)}` +
    (language ? `/${encodeURIComponent(language)}` : "");
  const data = await call(creds, "DELETE", path);
  // WATI también avisa del fallo con 200 + {ok:false}.
  if (data?.ok === false) {
    throw new WatiError(String(data?.result || data?.message || "WATI no pudo borrar la plantilla").slice(0, 300), 400, data);
  }
}

// ── Validación de plantillas nuevas (pura: cubierta por wati.test.ts) ────────

/** Meta acepta nombres en minúsculas con números y guiones bajos, hasta 512. */
export function normalizeTemplateName(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")  // quita tildes: Meta no las admite
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
}

/** Variables del cuerpo, en orden y sin repetir: {{name}} → ["name"]. */
export function templateVariables(body: unknown): string[] {
  const out: string[] = [];
  const re = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(body ?? ""))) !== null) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export interface TemplateDraft {
  name: string;
  body: string;
  language: string;
  category: "MARKETING" | "UTILITY";
  quickReplies: string[];
  footer: string;
  variables: string[];
}

/**
 * Normaliza y valida lo que el usuario escribe en Predictable antes de
 * mandarlo a Meta. Lanza WatiError 400 con el motivo en español: rebotar aquí
 * es gratis, rebotar en Meta cuesta una revisión y un nombre quemado.
 */
/** Texto del botón de baja (opcional en las plantillas creadas desde Predictable). */
export const UNSUBSCRIBE_BUTTON = "Darse de baja";

export function validateTemplateDraft(input: Json): TemplateDraft {
  const name = normalizeTemplateName(input?.name);
  if (name.length < 3) {
    throw new WatiError("El nombre de la plantilla necesita al menos 3 letras (solo minúsculas, números y guiones bajos).", 400);
  }
  const body = String(input?.body ?? "").replace(/\r\n/g, "\n").trim();
  if (body.length < 10) throw new WatiError("Escribe el texto de la plantilla (al menos 10 caracteres).", 400);
  if (body.length > 1024) throw new WatiError("Meta limita el cuerpo de una plantilla a 1024 caracteres.", 400);
  if (/\n{3,}/.test(body)) throw new WatiError("Meta rechaza las plantillas con tres o más saltos de línea seguidos.", 400);

  const variables = templateVariables(body);
  if (variables.length > 5) throw new WatiError("Usa como máximo 5 variables en una plantilla.", 400);
  const openBraces = (body.match(/\{\{/g) ?? []).length;
  if (openBraces !== variables.length) {
    throw new WatiError("Hay una variable mal escrita. Usa exactamente {{nombre_de_variable}}, sin espacios raros ni tildes.", 400);
  }

  // Reglas de Meta para variables en el cuerpo (si no, responde solo
  // "Invalid parameter", sin decir cuál): nombres en minúsculas, ni al inicio
  // ni al final del texto, y nunca dos pegadas.
  const rawVars = body.match(/\{\{[^}]*\}\}/g) ?? [];
  if (rawVars.some((v) => /[A-Z]/.test(v))) {
    throw new WatiError("Meta solo admite variables en minúsculas: usa {{name}}, {{company}}… (no {{Name}}).", 400);
  }
  if (/^\{\{[^}]*\}\}/.test(body)) {
    throw new WatiError("Meta no admite que el texto empiece con una variable. Antepón una palabra, por ejemplo «Hola {{name}}».", 400);
  }
  if (/\{\{[^}]*\}\}$/.test(body)) {
    throw new WatiError("Meta no admite que el texto termine con una variable. Agrega algo después, por ejemplo un punto o «¿Qué tal todo?».", 400);
  }
  if (/\}\}\{\{/.test(body)) {
    throw new WatiError("Meta no admite dos variables pegadas ({{a}}{{b}}): separa con texto.", 400);
  }

  // Los botones son opcionales (2026-10-09): ya no se impone "Darse de baja"
  // (las plantillas de seguimiento no lo llevan). Si el usuario lo escribe,
  // wati-webhook lo sigue reconociendo como baja (isOptOut).
  const quickReplies = (Array.isArray(input?.quick_replies) ? input.quick_replies : [])
    .map((t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 25))
    .filter((t: string, i: number, a: string[]) => t.length > 0 && a.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i)
    .slice(0, 3);

  const category = String(input?.category ?? "MARKETING").toUpperCase() === "UTILITY" ? "UTILITY" : "MARKETING";
  const language = /^[a-z]{2}(_[A-Za-z]{2})?$/.test(String(input?.language ?? "")) ? String(input.language) : "es";
  const footer = String(input?.footer ?? "").replace(/\s+/g, " ").trim().slice(0, 60);

  return { name, body, language, category: category as "MARKETING" | "UTILITY", quickReplies, footer, variables };
}

// ── Webhooks: qué se puede y qué no ─────────────────────────────────────────

/**
 * true si WATI rechazó el POST porque el tenant ya llegó a su tope de
 * webhooks ("Number of Webhooks exceed limitation"). No es un error de
 * credenciales ni de URL: es "ya hay uno puesto". Como la API no deja
 * listarlos ni borrarlos, reintentar nunca lo arregla.
 */
export function isWebhookLimitError(err: unknown): boolean {
  const txt = err instanceof WatiError
    ? `${err.message} ${JSON.stringify(err.body ?? "")}`
    : String((err as Error)?.message ?? err ?? "");
  return /exceed.*limit|limit.*exceed|maximum number of webhook|webhook.*limitation/i.test(txt);
}

// ── Envíos ──────────────────────────────────────────────────────────────────

export interface SendTemplateInput {
  templateName: string;
  broadcastName: string;
  phone: string;                     // dígitos con código de país
  localMessageId: string;            // nuestro id: vuelve en cada webhook
  params: Record<string, string>;    // {{name}} → value
  channel?: string;                  // número/nombre del canal (opcional)
}

export interface SendResult {
  accepted: boolean;
  broadcastId: string | null;
  errors: string[];
}

/** POST /api/ext/v3/messageTemplates/send (un solo destinatario). */
export async function sendTemplate(creds: WatiCreds, input: SendTemplateInput): Promise<SendResult> {
  const body: Json = {
    template_name: input.templateName,
    broadcast_name: input.broadcastName.slice(0, 120),
    recipients: [{
      phone_number: digits(input.phone),
      local_message_id: input.localMessageId,
      custom_params: Object.entries(input.params).map(([name, value]) => ({ name, value })),
    }],
  };
  if (input.channel && digits(input.channel).length >= 8) body.channel = digits(input.channel);
  const data = await call(creds, "POST", "/api/ext/v3/messageTemplates/send", body);
  const rec = Array.isArray(data?.recipients) ? data.recipients[0] : null;
  const errors: string[] = Array.isArray(rec?.errors) ? rec.errors.map(String) : [];
  if (data?.error) errors.push(String(data.error));
  return {
    accepted: data?.success !== false && errors.length === 0,
    broadcastId: data?.broadcast_id ? String(data.broadcast_id) : null,
    errors,
  };
}

/** POST /api/ext/v3/conversations/messages/text — solo con sesión activa (24 h). */
export async function sendText(creds: WatiCreds, phone: string, text: string, channel?: string, replyContextId?: string): Promise<{ id: string | null; conversationId: string | null }> {
  const body: Json = { target: digits(phone), text };
  // Responder citando un mensaje (wamid de WhatsApp). Es el mismo campo que usa
  // la API v1 de WATI; si la v3 lo rechazara, inbox-send reintenta sin él.
  if (replyContextId) body.replyContextId = replyContextId;
  // Igual que sendTemplate: sin `channel` WATI no sabe desde qué número enviar.
  if (channel && digits(channel).length >= 8) body.channel = digits(channel);
  const data = await call(creds, "POST", "/api/ext/v3/conversations/messages/text", body);
  const m = data?.message ?? data ?? {};
  return { id: m.id ? String(m.id) : null, conversationId: m.conversation_id ? String(m.conversation_id) : null };
}

/** Tope de un archivo que se manda desde la bandeja (WhatsApp: 16 MB en video y audio, 5 MB en fotos). */
export const SEND_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const SEND_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Tipo de mensaje de WhatsApp que sale de un archivo, por su MIME. */
export function mediaKindForMime(mime: unknown): "image" | "video" | "audio" | "document" {
  const m = String(mime ?? "").toLowerCase();
  // Meta solo acepta JPEG y PNG como foto: cualquier otra imagen sale como documento.
  if (m === "image/jpeg" || m === "image/png") return "image";
  if (m === "video/mp4" || m === "video/3gpp") return "video";
  if (/^audio\//.test(m)) return "audio";
  return "document";
}

/**
 * POST /api/ext/v3/conversations/messages/file (multipart) — foto, video,
 * audio o documento con pie opcional. Solo con sesión activa (24 h), igual
 * que el texto. `target` = "<canal>:<teléfono>" para elegir el número.
 */
export async function sendFile(
  creds: WatiCreds, phone: string, file: Blob, fileName: string, caption?: string, channel?: string,
): Promise<{ id: string | null; conversationId: string | null; type: string | null }> {
  const form = new FormData();
  const ch = channel && digits(channel).length >= 8 ? digits(channel) : "";
  form.append("target", ch ? `${ch}:${digits(phone)}` : digits(phone));
  form.append("file", file, fileName);
  if (caption) form.append("caption", caption);
  const path = "/api/ext/v3/conversations/messages/file";
  const res = await fetch(`${baseFor(creds, path)}${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(60_000),
    headers: { "Authorization": `Bearer ${creds.token}`, "Accept": "application/json" },
    body: form,
  });
  const text = await res.text();
  let data: Json = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok || data?.ok === false) {
    const msg = data?.error?.message || data?.message || data?.info || `WATI respondió ${res.status}`;
    const detail = errorDetail(data);
    const full = detail && !String(msg).includes(detail) ? `${msg} — ${detail}` : String(msg);
    throw new WatiError(full.slice(0, 400), res.ok ? 400 : res.status, data);
  }
  const m = data?.message ?? data ?? {};
  return {
    id: m.id ? String(m.id) : null,
    conversationId: m.conversation_id ? String(m.conversation_id) : null,
    type: m.type ? String(m.type) : null,
  };
}

// ── Reacciones ──────────────────────────────────────────────────────────────

/**
 * El set rápido de reacciones de WhatsApp (lo usan los tests de
 * isReactionEmoji). Las reacciones solo se RECIBEN: la API de WATI no permite
 * enviarlas — sendDirectSendMessage rechaza type "reaction" con «Type must be
 * 'text' or 'interactive'» (2026-10-01) y no hay otro endpoint documentado.
 */
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

/**
 * ¿Sirve como reacción? Un solo emoji (con sus modificadores: tono de piel,
 * variante, ZWJ) o "" para quitar la reacción. Nada de letras ni números: la
 * reacción no es un canal para colar texto.
 */
export function isReactionEmoji(raw: unknown): boolean {
  const s = String(raw ?? "");
  if (s === "") return true;
  if (s.length > 16 || /[\p{L}\p{N}\s]/u.test(s)) return false;
  return /\p{Extended_Pictographic}/u.test(s);
}

/**
 * Reacción que llega en el webhook `message` (type "reaction"). WATI no
 * documenta dónde van el emoji y el mensaje reaccionado, así que se leen los
 * lugares posibles: la forma de Meta ({reaction:{emoji,message_id}}), `data`
 * y los campos planos (`text` + `replyContextId`). `emoji` "" = la quitó.
 */
export function parseReaction(ev: Json): { emoji: string; target: string | null } | null {
  if (String(ev?.type ?? "").toLowerCase() !== "reaction") return null;
  let data: Json = ev?.data;
  if (typeof data === "string") { try { data = JSON.parse(data); } catch { data = null; } }
  const r: Json = ev?.reaction ?? data?.reaction ?? data ?? {};
  const emojiRaw = r?.emoji ?? ev?.text ?? "";
  const emoji = isReactionEmoji(emojiRaw) ? String(emojiRaw) : "";
  const targetRaw = r?.message_id ?? r?.messageId ?? r?.whatsappMessageId ?? ev?.replyContextId ?? ev?.context?.id ?? null;
  const target = targetRaw ? String(targetRaw) : null;
  return { emoji, target };
}

// ── Medios entrantes (fotos, videos, stickers, audios, documentos) ──────────

/** Tipos de mensaje de WATI que traen un archivo descargable. */
export const MEDIA_TYPES = ["image", "video", "sticker", "audio", "voice", "document"] as const;

export function isMediaType(type: unknown): boolean {
  return (MEDIA_TYPES as readonly string[]).includes(String(type ?? ""));
}

/** Tope de lo que se descarga (WhatsApp limita los medios a 16 MB; los documentos a 100). */
export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Nombre de archivo de WATI dentro de `data` del webhook ("data/images/x.jpg"
 * o una URL …/showFile?fileName=data/images/x.jpg). Sirve para el camino v1
 * (/api/v1/getMedia?fileName=…) cuando el v3 por id no responde.
 */
export function mediaFileName(data: unknown): string | null {
  if (data == null) return null;
  if (typeof data === "object") {
    const d = data as Json;
    return mediaFileName(d.fileName ?? d.file_name ?? d.url ?? d.link ?? d.path ?? null);
  }
  const s = String(data).trim();
  if (!s) return null;
  const q = s.match(/[?&]fileName=([^&#]+)/i);
  if (q) { try { return decodeURIComponent(q[1]); } catch { return q[1]; } }
  if (/^data\//i.test(s)) return s;
  return null;
}

/**
 * Content-Type real del archivo. WATI responde `application/octet-stream`, y
 * con eso el navegador no pinta ni la imagen ni el sticker: se deduce de los
 * primeros bytes y, si no se reconoce, del tipo de mensaje.
 */
export function sniffMediaType(bytes: Uint8Array, msgType: string, header?: string | null): string {
  const h = String(header ?? "").split(";")[0].trim().toLowerCase();
  const b = bytes;
  const at = (i: number, s: string) => s.split("").every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (b.length >= 6 && at(0, "GIF8")) return "image/gif";
  if (b.length >= 12 && at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (b.length >= 5 && at(0, "%PDF-")) return "application/pdf";
  if (b.length >= 4 && at(0, "OggS")) return "audio/ogg";
  if (b.length >= 3 && at(0, "ID3")) return "audio/mpeg";
  if (b.length >= 12 && at(4, "ftyp")) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^M4A/.test(brand)) return "audio/mp4";
    if (/^(3gp|3g2)/.test(brand)) return "video/3gpp";
    return msgType === "audio" || msgType === "voice" ? "audio/mp4" : "video/mp4";
  }
  if (h && h !== "application/octet-stream" && h !== "binary/octet-stream") return h;
  const byType: Record<string, string> = {
    image: "image/jpeg", sticker: "image/webp", video: "video/mp4",
    audio: "audio/ogg", voice: "audio/ogg", document: "application/octet-stream",
  };
  return byType[msgType] ?? "application/octet-stream";
}

async function fetchBinary(creds: WatiCreds, path: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; header: string | null }> {
  const res = await fetch(`${baseFor(creds, path)}${path}`, {
    method: "GET",
    signal: AbortSignal.timeout(30_000),
    headers: { "Authorization": `Bearer ${creds.token}`, "Accept": "*/*" },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new WatiError(`WATI respondió ${res.status} al descargar el archivo`, res.status, { raw: text.slice(0, 300) });
  }
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MEDIA_MAX_BYTES) throw new WatiError("El archivo es demasiado grande para mostrarlo aquí.", 413);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MEDIA_MAX_BYTES) throw new WatiError("El archivo es demasiado grande para mostrarlo aquí.", 413);
  const header = res.headers.get("content-type");
  // Un 200 con JSON o HTML es un error disfrazado (id desconocido, login).
  if (/json|html/i.test(header ?? "") && bytes.byteLength < 4096) {
    throw new WatiError("WATI no devolvió el archivo.", 404, { raw: new TextDecoder().decode(bytes).slice(0, 300) });
  }
  return { bytes, header };
}

/** GET /api/ext/v3/conversations/messages/file/{message_id} (id de WATI, no el WAMID). */
export function getMediaByMessageId(creds: WatiCreds, messageId: string) {
  return fetchBinary(creds, `/api/ext/v3/conversations/messages/file/${encodeURIComponent(messageId)}`);
}

/** GET /{tenant}/api/v1/getMedia?fileName=… (legacy; nombre sacado de `data` del webhook). */
export function getMediaByFileName(creds: WatiCreds, fileName: string) {
  return fetchBinary(creds, `/api/v1/getMedia?fileName=${encodeURIComponent(fileName)}`);
}

/**
 * Id de WATI de un mensaje (entrante, o saliente con owner) que se guardó sin él (antes del
 * 2026-09-30 el webhook solo guardaba el WAMID). Busca en el historial de la
 * conversación un mensaje del lead del mismo tipo creado a ±5 s.
 */
export async function findInboundMessageId(creds: WatiCreds, phone: string, type: string, sentAt: string, wamid?: string | null, owner = false): Promise<string | null> {
  const target = new Date(sentAt).getTime();
  if (!digits(phone) || isNaN(target)) return null;
  let best: { id: string; diff: number } | null = null;
  for (let page = 1; page <= 3; page++) {
    const data = await call(creds, "GET", `/api/ext/v3/conversations/${encodeURIComponent(digits(phone))}/messages?page_number=${page}&page_size=100`);
    const list: Json[] = Array.isArray(data?.message_list) ? data.message_list : [];
    for (const m of list) {
      if (!m?.id) continue;
      const mw = m.whatsapp_message_id ?? m.whatsappMessageId ?? null;
      if (wamid && mw && String(mw) === wamid) return String(m.id);
      // owner = true: un archivo que mandamos nosotros (desde WATI o la bandeja).
      if ((m.owner === true) !== owner || String(m.type ?? "") !== type) continue;
      const diff = Math.abs(new Date(m.created ?? m.timestamp).getTime() - target);
      if (!isNaN(diff) && diff <= 5_000 && (!best || diff < best.diff)) best = { id: String(m.id), diff };
    }
    if (best || list.length < 100) break;
    // La lista viene de lo más nuevo a lo más viejo: si el último de la página ya es anterior, no hay más que buscar.
    const oldest = list[list.length - 1];
    if (new Date(oldest?.created ?? oldest?.timestamp).getTime() < target - 60_000) break;
  }
  return best?.id ?? null;
}

/**
 * Ids que WATI guarda de un mensaje identificado por su WAMID: el suyo (`id`,
 * que es lo que guardan las respuestas de la bandeja como provider_message_id)
 * y el nuestro (`local_message_id`, el de las plantillas). Sirve para enlazar
 * una reacción a un saliente que se guardó sin wamid. Hasta 3 páginas de 100.
 */
export async function findIdsByWamid(creds: WatiCreds, phone: string, wamid: string): Promise<string[]> {
  if (!digits(phone) || !wamid) return [];
  for (let page = 1; page <= 3; page++) {
    const data = await call(creds, "GET", `/api/ext/v3/conversations/${encodeURIComponent(digits(phone))}/messages?page_number=${page}&page_size=100`);
    const list: Json[] = Array.isArray(data?.message_list) ? data.message_list : [];
    const m = list.find((x) => String(x?.whatsapp_message_id ?? x?.whatsappMessageId ?? "") === wamid);
    if (m) return [m.id, m.local_message_id, m.localMessageId].filter(Boolean).map(String);
    if (list.length < 100) break;
  }
  return [];
}

// ── Historial ───────────────────────────────────────────────────────────────

/** GET /api/ext/v3/conversations/{phone}/messages — de lo más nuevo a lo más viejo. */
export async function listConversationMessages(creds: WatiCreds, phone: string, page = 1, pageSize = 100): Promise<Json[]> {
  const data = await call(creds, "GET", `/api/ext/v3/conversations/${encodeURIComponent(digits(phone))}/messages?page_number=${page}&page_size=${pageSize}`);
  return Array.isArray(data?.message_list) ? data.message_list : [];
}

/**
 * Igual que listConversationMessages, pero prueba las dos formas del número
 * (52… y 521… en México, 54… y 549… en Argentina) hasta encontrar la
 * conversación: WATI la guarda con la forma con la que se creó el contacto, y
 * un contacto que ya existía con 521… responde vacío a 52…. Sin esto la
 * reconciliación de recibos dio por perdido un saliente que el lead había
 * contestado (2026-10-06).
 */
export async function listConversationMessagesAnyForm(creds: WatiCreds, phone: string, page = 1, pageSize = 100): Promise<Json[]> {
  let list: Json[] | null = null;
  let notFound: unknown = null;
  for (const p of phoneVariants(phone)) {
    try {
      list = await listConversationMessages(creds, p, page, pageSize);
    } catch (e) {
      if (e instanceof WatiError && e.status === 404) { notFound = e; continue; }
      throw e;
    }
    if (list.length) return list;
  }
  if (list === null && notFound) throw notFound;
  return list ?? [];
}

/** GET /api/ext/v3/contacts — una página de contactos (wa_id, last_updated…). */
export async function listContactsPage(creds: WatiCreds, page = 1, pageSize = 100): Promise<Json[]> {
  const data = await call(creds, "GET", `/api/ext/v3/contacts?page_number=${page}&page_size=${pageSize}`);
  return Array.isArray(data?.contact_list) ? data.contact_list : [];
}

// ── Webhooks ────────────────────────────────────────────────────────────────

/**
 * Eventos que nos interesan. WATI nombra el evento en el payload como
 * `eventType` ("message", "templateMessageSent_v2", …); en la creación por
 * API se pasan sin el sufijo de versión.
 */
export const WEBHOOK_EVENTS = [
  "message",
  "newContactMessageReceived",
  "sessionMessageSent",
  "templateMessageSent",
  "sentMessageDELIVERED",
  "sentMessageREAD",
  "sentMessageREPLIED",
  "templateMessageFailed",
  // "templateReviewed" existe como evento pero la API de creación lo rechaza
  // ("Invalid event types", comprobado el 2026-09-01): el estado de las
  // plantillas se refresca leyéndolas, no por webhook.
];

/**
 * POST /api/v2/webhookEndpoints — registra nuestra URL para el canal dado.
 *
 * Es lo ÚNICO que la API de webhooks permite: no hay GET para listarlos ni
 * DELETE para reemplazarlos (405, comprobado el 2026-09-14). Si el tenant ya
 * llegó a su tope responde "Number of Webhooks exceed limitation" y no hay
 * forma programática de saber qué URL ocupa el cupo: se le pide al usuario
 * que la pegue a mano y se confirma cuando WATI nos llama.
 */
export async function createWebhook(creds: WatiCreds, url: string, channelPhone?: string): Promise<{ id: string | null }> {
  const entry: Json = { status: 1, url, eventTypes: WEBHOOK_EVENTS };
  if (channelPhone && digits(channelPhone).length >= 8) entry.phoneNumber = digits(channelPhone);
  const data = await call(creds, "POST", "/api/v2/webhookEndpoints", [entry]);
  if (data?.ok === false) {
    throw new WatiError(String(data?.message || data?.error || "WATI no aceptó el webhook").slice(0, 300), 400, data);
  }
  const first = Array.isArray(data?.result) ? data.result[0] : data?.result;
  return { id: first?.id ? String(first.id) : null };
}

/** Traducción al español de los errores de WATI/Meta que el usuario verá. */
export function humanError(err: unknown): string {
  if (err instanceof WatiError) {
    if (err.status === 401) return "WATI rechazó el token (401). Pega el token vigente: en WATI → API Docs, el campo \"Access Token\" (sin la palabra Bearer), o un token nuevo de Create API Token.";
    if (err.status === 403) return "El token de WATI no tiene permisos para esta operación (revisa los scopes al generarlo).";
    if (err.status === 404) return "WATI no encontró el recurso. Revisa la URL del API endpoint (debe incluir tu tenant id).";
    if (err.status === 429) return "WATI limitó las solicitudes. Reintenta en unos segundos.";
    if (err.status >= 500) {
      return `WATI tuvo un error interno (${err.status}) y no dijo el motivo. Reintenta en unos minutos; si sigue, prueba enviarlo desde el panel de WATI: si ahí también falla, es de su cuenta y lo resuelve su soporte. [${err.message}]`;
    }
    if (isWebhookLimitError(err)) {
      return "Tu cuenta de WATI ya llegó al máximo de webhooks y su API no permite listarlos ni borrarlos. Revisa la lista en WATI → Webhooks y deja puesta la URL de Predictable.";
    }
    const hint = metaErrorHint(err.message);
    return hint ? `${hint} [${err.message}]` : err.message;
  }
  return (err as Error)?.message || String(err);
}

/** Fila del catálogo tal como se guarda en config (sin campos que no usamos). */
export function trimTemplate(t: WatiTemplate) {
  return {
    id: t.id,
    name: t.name,
    status: t.status || "PENDING",
    category: t.category,
    language: t.language,
    body: String(t.body ?? "").slice(0, 1024),
    footer: t.footer,
    quality: t.quality,
    buttons: t.buttons.slice(0, 5),
    last_modified: t.last_modified,
  };
}

/** ¿Alguna plantilla del catálogo sigue esperando el veredicto de Meta? */
export function hasPendingTemplates(all: Array<{ status?: string | null }> | null | undefined): boolean {
  return (all ?? []).some((t) => !isTemplateApproved(t.status) && !isTemplateDead(t.status));
}
