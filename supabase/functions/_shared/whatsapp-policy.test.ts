/**
 * deno test supabase/functions/_shared/whatsapp-policy.test.ts
 *
 * Cubre la política de envío de WhatsApp (_shared/whatsapp-policy.ts):
 *  • la clasificación del estado de una plantilla (DELETED y REJECTED son
 *    terminales: el paso se omite, nunca se reintenta cada 6 h para siempre);
 *  • la validación de una plantilla nueva antes de mandarla a Meta;
 *  • los bloqueos de la cuenta (131037) y las fallas de plantilla (#132xxx);
 *  • archivos, reacciones y las formas de un mismo número (52/521, 54/549).
 */

import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import * as p from "./whatsapp-policy.ts";
import {
  ACCOUNT_BLOCK_RETRY_MS,
  accountBlockCode,
  metaErrorHint,
  accountBlockMessage,
  activeTemplateFault,
  templateFaultCode,
  TEMPLATE_FAULT_TTL_MS,
  activeAccountBlock,
  isTemplateApproved,
  isTemplateDead,
  isReactionEmoji,
  normalizeTemplateName,
  REACTION_EMOJIS,
  templateVariables,
  validateTemplateDraft,
  WhatsAppError,
} from "./whatsapp-policy.ts";

Deno.test("isTemplateDead: estados terminales de Meta", () => {
  for (const s of ["DELETED", "deleted", "PENDING_DELETION", "REJECTED", "PAUSED", "DISABLED", "ARCHIVED", "ERROR"]) {
    assertEquals(isTemplateDead(s), true, s);
  }
});

Deno.test("isTemplateDead: los estados vivos se esperan, no se omiten", () => {
  // LIMIT_EXCEEDED sí se recupera solo (Meta la rehabilita), así que se espera.
  for (const s of ["APPROVED", "PENDING", "IN_APPEAL", "LIMIT_EXCEEDED", "", null, undefined]) {
    assertEquals(isTemplateDead(s), false, String(s));
  }
});

Deno.test("isTemplateApproved: solo APPROVED envía", () => {
  assertEquals(isTemplateApproved("APPROVED"), true);
  assertEquals(isTemplateApproved("approved"), true);
  assertEquals(isTemplateApproved("PENDING"), false);
  assertEquals(isTemplateApproved("DELETED"), false);
  assertEquals(isTemplateApproved(null), false);
});

Deno.test("normalizeTemplateName deja el nombre como lo quiere Meta", () => {
  assertEquals(normalizeTemplateName("Saludo Inicial"), "saludo_inicial");
  assertEquals(normalizeTemplateName("Promoción de Año Nuevo!"), "promocion_de_ano_nuevo");
  assertEquals(normalizeTemplateName("  __hola--mundo__  "), "hola_mundo");
  assertEquals(normalizeTemplateName("YA_ESTA_BIEN"), "ya_esta_bien");
  assertEquals(normalizeTemplateName(null), "");
});

Deno.test("templateVariables las lee en orden y sin repetir", () => {
  assertEquals(templateVariables("Hola {{name}}, soy de {{company}}. Chau {{name}}."), ["name", "company"]);
  assertEquals(templateVariables("Hola {{ name }}"), ["name"]);
  assertEquals(templateVariables("Sin variables"), []);
});

Deno.test("validateTemplateDraft normaliza el borrador completo", () => {
  const d = validateTemplateDraft({
    name: "Mi Plantilla",
    body: "  Hola {{name}}! Te escribo de {{company}}.  ",
    category: "utility",
    language: "es",
    quick_replies: ["Sí, cuéntame", "  ", "Darse de baja", "Cuarto botón"],
    footer: "Enviado por Predictable",
  });
  assertEquals(d.name, "mi_plantilla");
  assertEquals(d.body, "Hola {{name}}! Te escribo de {{company}}.");
  assertEquals(d.category, "UTILITY");
  assertEquals(d.language, "es");
  // Meta admite 3 botones de respuesta rápida; los vacíos no cuentan y
  // "Darse de baja" ya no se impone (solo está si el usuario lo escribe).
  assertEquals(d.quickReplies, ["Sí, cuéntame", "Darse de baja", "Cuarto botón"]);
  assertEquals(d.variables, ["name", "company"]);
  assertEquals(d.footer, "Enviado por Predictable");
});

Deno.test("validateTemplateDraft cae a los valores por defecto", () => {
  const d = validateTemplateDraft({ name: "hola_mundo", body: "Buenas, te escribo desde Predictable." });
  assertEquals(d.category, "MARKETING");
  assertEquals(d.language, "es");
  // Sin botones propios, la plantilla sale sin botones (seguimiento).
  assertEquals(d.quickReplies, []);
  assertEquals(d.variables, []);
});

Deno.test("validateTemplateDraft rechaza lo que Meta rechazaría", () => {
  assertThrows(() => validateTemplateDraft({ name: "ab", body: "Un cuerpo suficientemente largo." }), WhatsAppError);
  assertThrows(() => validateTemplateDraft({ name: "hola_mundo", body: "corto" }), WhatsAppError);
  assertThrows(() => validateTemplateDraft({ name: "hola_mundo", body: "x".repeat(1100) }), WhatsAppError);
  // Tres saltos de línea seguidos: Meta los rechaza.
  assertThrows(() => validateTemplateDraft({ name: "hola_mundo", body: "Hola\n\n\nadiós de nuevo" }), WhatsAppError);
  // Variable mal escrita: {{ se abre pero no cierra bien.
  assertThrows(() => validateTemplateDraft({ name: "hola_mundo", body: "Hola {{na me}}, qué tal todo?" }), WhatsAppError);
  assertThrows(
    () => validateTemplateDraft({ name: "hola_mundo", body: "{{a}} {{b}} {{c}} {{d}} {{e}} {{f}} texto de relleno" }),
    WhatsAppError,
  );
});

Deno.test("validateTemplateDraft aplica las reglas de Meta sobre variables", () => {
  const ok = (body: string) => validateTemplateDraft({ name: "hola_mundo", body });
  ok("Hola {{name}}, vi que en {{company}} están creciendo. Qué tal?");
  assertThrows(() => ok("{{name}}, te escribo para saludarte."), WhatsAppError);
  assertThrows(() => ok("Te escribo para saludarte, {{name}}"), WhatsAppError);
  assertThrows(() => ok("Hola {{name}}{{company}} qué tal todo?"), WhatsAppError);
  assertThrows(() => ok("Hola {{Name}}, qué tal todo por ahí?"), WhatsAppError);
});

Deno.test("metaErrorHint explica Invalid parameter", () => {
  assert(String(metaErrorHint("Invalid parameter")).includes("variable"));
});

Deno.test("accountBlockCode: el nombre visible sin aprobar es un bloqueo de la cuenta", () => {
  // Texto real del error de Meta (2026-09-23).
  assertEquals(accountBlockCode("131037 OAuthException! (#131037) WhatsApp provided number needs display name approval before message can be sent."), "131037");
  assertEquals(accountBlockCode("(#131037)"), "131037");
});

Deno.test("accountBlockCode: las fallas de un lead concreto no bloquean la cuenta", () => {
  for (const d of [
    "131049 Message undeliverable as Meta has restricted it for higher quality messaging - retry again in a few days",
    "131026 Meta has restricted marketing messages to US recipients, other templates can still be sent",
    "130497 Business account is restricted from messaging users in this country.",
    "1310370 otro código",
    "",
    null,
    undefined,
  ]) {
    assertEquals(accountBlockCode(d), null, String(d));
  }
});

Deno.test("accountBlockMessage: le dice al usuario dónde se arregla", () => {
  assert(accountBlockMessage("131037").includes("nombre visible"));
  assert(accountBlockMessage("999").includes("999"));
});

Deno.test("activeAccountBlock: vigente solo durante el plazo de reintento", () => {
  const at = new Date("2026-09-23T22:00:00Z");
  const cfg = { send_block: { code: "131037", at: at.toISOString() } };
  assertEquals(activeAccountBlock(cfg, new Date(at.getTime() + 60_000))?.code, "131037");
  assertEquals(activeAccountBlock(cfg, new Date(at.getTime() + ACCOUNT_BLOCK_RETRY_MS)), null);
  assertEquals(activeAccountBlock({}, at), null);
  assertEquals(activeAccountBlock(null, at), null);
  assertEquals(activeAccountBlock({ send_block: { code: "131037", at: "no es fecha" } }, at), null);
});

// ── Reacciones (2026-09-30) ─────────────────────────────────────────────────

Deno.test("isReactionEmoji: un emoji o vacío; nunca texto", () => {
  for (const e of REACTION_EMOJIS) assert(isReactionEmoji(e), e);
  assert(isReactionEmoji(""));
  assert(isReactionEmoji("👍🏽"));
  assert(isReactionEmoji("👨‍💻"));
  assert(!isReactionEmoji("ok"));
  assert(!isReactionEmoji("👍 gracias"));
  assert(!isReactionEmoji("1"));
  assert(!isReactionEmoji("👍".repeat(10)));
});

Deno.test("isMediaType: solo los tipos con archivo", () => {
  for (const t of ["image", "video", "sticker", "audio", "voice", "document"]) assertEquals(p.isMediaType(t), true);
  for (const t of ["text", "button", "location", "reaction", "", undefined]) assertEquals(p.isMediaType(t), false);
});

Deno.test("sniffMediaType: los bytes mandan sobre un octet-stream", () => {
  const b = (...xs: (number | string)[]) => new Uint8Array(xs.flatMap((x) => typeof x === "string" ? x.split("").map((c) => c.charCodeAt(0)) : [x]));
  assertEquals(p.sniffMediaType(b(0xff, 0xd8, 0xff, 0xe0), "image", "application/octet-stream"), "image/jpeg");
  assertEquals(p.sniffMediaType(b("RIFF", 0, 0, 0, 0, "WEBPVP8 "), "sticker", "application/octet-stream"), "image/webp");
  assertEquals(p.sniffMediaType(b(0x89, "PNG", 13, 10, 26, 10), "image", null), "image/png");
  assertEquals(p.sniffMediaType(b("OggS", 0), "voice", "application/octet-stream"), "audio/ogg");
  assertEquals(p.sniffMediaType(b(0, 0, 0, 0x18, "ftypmp42"), "video", null), "video/mp4");
  assertEquals(p.sniffMediaType(b("%PDF-1.7"), "document", null), "application/pdf");
  // Sin firma conocida: el header si es útil, si no el tipo de mensaje.
  assertEquals(p.sniffMediaType(b(1, 2, 3), "document", "application/vnd.ms-excel"), "application/vnd.ms-excel");
  assertEquals(p.sniffMediaType(b(1, 2, 3), "sticker", "application/octet-stream"), "image/webp");
});

Deno.test("mediaKindForMime: solo JPEG/PNG salen como foto; lo demás, según su familia", () => {
  assertEquals(p.mediaKindForMime("image/jpeg"), "image");
  assertEquals(p.mediaKindForMime("image/png"), "image");
  assertEquals(p.mediaKindForMime("image/webp"), "document");
  assertEquals(p.mediaKindForMime("video/mp4"), "video");
  assertEquals(p.mediaKindForMime("video/quicktime"), "document");
  assertEquals(p.mediaKindForMime("audio/ogg"), "audio");
  assertEquals(p.mediaKindForMime("application/pdf"), "document");
  assertEquals(p.mediaKindForMime(""), "document");
});

Deno.test("templateFaultCode: la plantilla que Meta no reconoce es culpa de la plantilla, no del lead", () => {
  assertEquals(templateFaultCode("OAuthException! (#132001) Template name does not exist in the translation"), "132001");
  assertEquals(templateFaultCode("132015 Template is paused"), "132015");
  for (const d of ["Message undeliverable", "130497 Business account is restricted from messaging users in this country.", "(#131037)", "1320010", "", null]) {
    assertEquals(templateFaultCode(d), null, String(d));
  }
});

Deno.test("activeTemplateFault: vale 24 h; después un lead vuelve a probar", () => {
  const now = new Date("2026-10-06T18:00:00Z");
  const config = { template_faults: { saludo: { code: "132001", at: "2026-10-06T16:02:13Z" } } };
  assertEquals(activeTemplateFault(config, "saludo", now)?.code, "132001");
  assertEquals(activeTemplateFault(config, "otra", now), null);
  assertEquals(activeTemplateFault(config, "saludo", new Date(Date.parse("2026-10-06T16:02:13Z") + TEMPLATE_FAULT_TTL_MS)), null);
  assertEquals(activeTemplateFault({}, "saludo", now), null);
});

// 2026-10-06: la respuesta de un lead de México llegó con waId 5218180993406 y
// la lista lo tenía como +52 81 8099 3406. La bandeja la mostró sin lead, con
// el nombre del perfil de WhatsApp y sin los mensajes que la campaña le mandó.

Deno.test("phoneKey: el 521 de México y el 549 de Argentina son el mismo número que 52/54", () => {
  assertEquals(p.phoneKey("5218180993406"), "528180993406");
  assertEquals(p.phoneKey("+52 81 8099 3406"), "528180993406");
  assertEquals(p.phoneKey("+52 1 81 8099 3406"), "528180993406");
  assertEquals(p.phoneKey("5491123456789"), "541123456789");
  assertEquals(p.phoneKey("0052 1 8180993406"), "528180993406");
  // Otros países y números que no son celulares de MX/AR quedan igual.
  assertEquals(p.phoneKey("51987654321"), "51987654321");
  assertEquals(p.phoneKey("14155552671"), "14155552671");
  assertEquals(p.phoneKey("52181809934"), "52181809934");
  assertEquals(p.phoneKey(""), "");
});

Deno.test("phoneVariants: las dos formas en que puede estar guardado el contact_ref", () => {
  assertEquals(new Set(p.phoneVariants("5218180993406")), new Set(["5218180993406", "528180993406"]));
  assertEquals(new Set(p.phoneVariants("+52 81 8099 3406")), new Set(["528180993406", "5218180993406"]));
  assertEquals(new Set(p.phoneVariants("541123456789")), new Set(["541123456789", "5491123456789"]));
  assertEquals(p.phoneVariants("51987654321"), ["51987654321"]);
  assertEquals(p.phoneVariants(""), []);
});

Deno.test("nameApprovalReleasesBlock: Meta aprobó el nombre → se suelta el 131037", () => {
  const block = { code: "131037", at: "2026-12-21T16:36:00Z" };
  assert(p.nameApprovalReleasesBlock({ send_block: block, quality: { name_status: "APPROVED" } }));
  assert(p.nameApprovalReleasesBlock({ send_block: block, quality: { name_status: "available_without_review" } }));
  // Nombre aún en revisión, rechazado o sin leer: el bloqueo sigue.
  for (const st of ["PENDING_REVIEW", "DECLINED", "EXPIRED", "", undefined]) {
    assertEquals(p.nameApprovalReleasesBlock({ send_block: block, quality: { name_status: st } }), false, String(st));
  }
  // Ya soltado (se está probando): no se vuelve a soltar en cada lectura.
  assertEquals(p.nameApprovalReleasesBlock({ send_block: { ...block, released: "name_approved" }, quality: { name_status: "APPROVED" } }), false);
  // Otro bloqueo o sin bloqueo: nada que soltar.
  assertEquals(p.nameApprovalReleasesBlock({ send_block: { code: "131999", at: block.at }, quality: { name_status: "APPROVED" } }), false);
  assertEquals(p.nameApprovalReleasesBlock({ quality: { name_status: "APPROVED" } }), false);
});

Deno.test("releasedAccountBlock: vence el plazo para probar un envío ya", () => {
  const now = new Date("2026-12-21T18:00:00Z");
  const released = p.releasedAccountBlock({ code: "131037", at: "2026-12-21T17:50:00Z", detail: "x" }, "name_approved", now);
  assertEquals(released.code, "131037");
  assertEquals(released.released, "name_approved");
  assertEquals(activeAccountBlock({ send_block: released }, now), null);
  // Si la prueba vuelve a fallar, el recibo sella un bloqueo nuevo sin `released`.
  assertEquals(p.nameApprovalReleasesBlock({ send_block: { code: "131037", at: now.toISOString() }, quality: { name_status: "APPROVED" } }), true);
});
