/**
 * _shared/whatsapp-policy.ts — reglas de WhatsApp que no dependen de cómo se
 * habla con Meta (pura: deno test en whatsapp-policy.test.ts).
 *
 * WhatsApp sale SOLO por Meta directo (Cloud API, Embedded Signup): el
 * cliente de la Graph API es `_shared/meta-whatsapp.ts` y el adaptador del
 * motor, la Bandeja y Canales es `_shared/whatsapp.ts`. Aquí vive la política
 * que comparten: números, plantillas muertas o aprobadas, el bloqueo de la
 * cuenta (131037), las fallas de plantilla (#132xxx), la validación de una
 * plantilla nueva, reacciones y medios.
 */

// deno-lint-ignore no-explicit-any
export type Json = any;

/** Error de validación con estado HTTP (una plantilla mal escrita = 400). */
export class WhatsAppError extends Error {
  status: number;
  body: Json;
  constructor(message: string, status: number, body?: Json) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function digits(phone: unknown): string {
  let d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  return d;
}

/**
 * Clave de un número para reconocer al mismo contacto. WhatsApp (en el wa_id)
 * escribe los celulares de México como 521 + 10 dígitos y los de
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

/** Códigos de error de Meta (Cloud API) → causa y arreglo en lenguaje del usuario. */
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

/**
 * Estados de plantilla de los que Meta no vuelve: DELETED / PENDING_DELETION
 * (el usuario la borró), REJECTED, PAUSED, DISABLED, ARCHIVED, ERROR.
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
 * del número sin aprobar (pasa con los números que entrega Meta mientras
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
 * Bloqueo vigente guardado en `channel_accounts.config.send_block` (lo sellan el
 * envío que Meta rechaza o el recibo de falla). Vigente = de hace menos de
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
 * envío aunque el catálogo la muestre APPROVED (2026-10-06:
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

// ── Validación de plantillas nuevas (pura: cubierta por whatsapp-policy.test.ts) ────────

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
 * mandarlo a Meta. Lanza WhatsAppError 400 con el motivo en español: rebotar aquí
 * es gratis, rebotar en Meta cuesta una revisión y un nombre quemado.
 */
/** Texto del botón de baja (opcional en las plantillas creadas desde Predictable). */
export const UNSUBSCRIBE_BUTTON = "Darse de baja";

export function validateTemplateDraft(input: Json): TemplateDraft {
  const name = normalizeTemplateName(input?.name);
  if (name.length < 3) {
    throw new WhatsAppError("El nombre de la plantilla necesita al menos 3 letras (solo minúsculas, números y guiones bajos).", 400);
  }
  const body = String(input?.body ?? "").replace(/\r\n/g, "\n").trim();
  if (body.length < 10) throw new WhatsAppError("Escribe el texto de la plantilla (al menos 10 caracteres).", 400);
  if (body.length > 1024) throw new WhatsAppError("Meta limita el cuerpo de una plantilla a 1024 caracteres.", 400);
  if (/\n{3,}/.test(body)) throw new WhatsAppError("Meta rechaza las plantillas con tres o más saltos de línea seguidos.", 400);

  const variables = templateVariables(body);
  if (variables.length > 5) throw new WhatsAppError("Usa como máximo 5 variables en una plantilla.", 400);
  const openBraces = (body.match(/\{\{/g) ?? []).length;
  if (openBraces !== variables.length) {
    throw new WhatsAppError("Hay una variable mal escrita. Usa exactamente {{nombre_de_variable}}, sin espacios raros ni tildes.", 400);
  }

  // Reglas de Meta para variables en el cuerpo (si no, responde solo
  // "Invalid parameter", sin decir cuál): nombres en minúsculas, ni al inicio
  // ni al final del texto, y nunca dos pegadas.
  const rawVars = body.match(/\{\{[^}]*\}\}/g) ?? [];
  if (rawVars.some((v) => /[A-Z]/.test(v))) {
    throw new WhatsAppError("Meta solo admite variables en minúsculas: usa {{name}}, {{company}}… (no {{Name}}).", 400);
  }
  if (/^\{\{[^}]*\}\}/.test(body)) {
    throw new WhatsAppError("Meta no admite que el texto empiece con una variable. Antepón una palabra, por ejemplo «Hola {{name}}».", 400);
  }
  if (/\{\{[^}]*\}\}$/.test(body)) {
    throw new WhatsAppError("Meta no admite que el texto termine con una variable. Agrega algo después, por ejemplo un punto o «¿Qué tal todo?».", 400);
  }
  if (/\}\}\{\{/.test(body)) {
    throw new WhatsAppError("Meta no admite dos variables pegadas ({{a}}{{b}}): separa con texto.", 400);
  }

  // Los botones son opcionales (2026-10-09): ya no se impone "Darse de baja"
  // (las plantillas de seguimiento no lo llevan). Si el usuario lo escribe,
  // la Bandeja lo sigue reconociendo como baja.
  const quickReplies = (Array.isArray(input?.quick_replies) ? input.quick_replies : [])
    .map((t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 25))
    .filter((t: string, i: number, a: string[]) => t.length > 0 && a.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i)
    .slice(0, 3);

  const category = String(input?.category ?? "MARKETING").toUpperCase() === "UTILITY" ? "UTILITY" : "MARKETING";
  const language = /^[a-z]{2}(_[A-Za-z]{2})?$/.test(String(input?.language ?? "")) ? String(input.language) : "es";
  const footer = String(input?.footer ?? "").replace(/\s+/g, " ").trim().slice(0, 60);

  return { name, body, language, category: category as "MARKETING" | "UTILITY", quickReplies, footer, variables };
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

// ── Reacciones ──────────────────────────────────────────────────────────────

/** Emojis rápidos del selector de reacciones de la Bandeja. */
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

// ── Medios entrantes (fotos, videos, stickers, audios, documentos) ──────────

/** Tipos de mensaje de WhatsApp que traen un archivo descargable. */
export const MEDIA_TYPES = ["image", "video", "sticker", "audio", "voice", "document"] as const;

export function isMediaType(type: unknown): boolean {
  return (MEDIA_TYPES as readonly string[]).includes(String(type ?? ""));
}

/** Tope de lo que se descarga (WhatsApp limita los medios a 16 MB; los documentos a 100). */
export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Content-Type real del archivo. Un proveedor que responde `application/octet-stream`
 * hace que el navegador no pinta ni la imagen ni el sticker: se deduce de los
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

/** ¿Alguna plantilla del catálogo sigue esperando el veredicto de Meta? */
export function hasPendingTemplates(all: Array<{ status?: string | null }> | null | undefined): boolean {
  return (all ?? []).some((t) => !isTemplateApproved(t.status) && !isTemplateDead(t.status));
}
