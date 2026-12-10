/**
 * Tarifario de créditos — lo que cobra cada acción (docs/PRICING.md).
 *
 * ESPEJO EXACTO de `js/credit-costs.js` (el catálogo que ve el usuario en los
 * badges antes de ejecutar algo): si cambias un número aquí, cámbialo allá en
 * el mismo PR. Cubierto por `credit-costs.test.ts`.
 *
 * 1 crédito ≈ 0.065 USD dentro del plan Starter. Cada precio deja el costo
 * real (tokens, búsquedas web, créditos de Apollo, minutos de Recall o
 * Deepgram) en ≤ ~40 % del valor de venta.
 */

export const CREDIT_COSTS = {
  // Enriquecimiento con la key de Apollo de la plataforma (con el Apollo
  // propio del cliente vía OAuth es gratis: lo paga su cuenta).
  enrich_email: 2,
  enrich_phone: 8,
  // Waterfall (docs/ENRICHMENT_WATERFALL.md): si Apollo no lo encuentra, los
  // demás proveedores en cascada, con las keys de la plataforma (se cobra
  // aunque el cliente tenga su Apollo). Solo por dato encontrado; el precio
  // es el mismo lo encuentre quien lo encuentre (proveedor más caro de la
  // cascada ≈ 0.06 USD por email y ≈ 0.6 USD por móvil → ≤ ~45 %). El email
  // incluye su verificación.
  enrich_email_waterfall: 3,
  enrich_phone_waterfall: 20,
  // Verificar un email que ya trajo Apollo sin «verified» (MillionVerifier /
  // Reoon / ZeroBounce ≈ 0.001–0.01 USD). Solo si el veredicto es concluyente
  // (válido, inválido o catch-all).
  email_verify: 1,

  // Registros públicos de empresas (company-registry). México (DENUE) y
  // Colombia (datos.gov.co) son fuentes gratuitas, igual que la ficha por
  // CNPJ (BrasilAPI): 0. La búsqueda de Brasil va por CNPJá, que cobra por
  // consulta: una página de hasta 25 empresas, o una ficha buscada por el
  // dominio del email de registro. Revisar con el contrato de CNPJá.
  registry_search_br: 5,
  // Búsqueda de empresas (Buscar → Empresas) con la base integrada (la key de
  // Apollo de la plataforma): cada página cuesta 1 crédito de Apollo. Desde el
  // 2026-11-23 viene por defecto en toda cuenta; con el Apollo propio es gratis.
  enrich_company_search: 2,
  registry_lookup_br: 1,

  // Mensajes IA.
  outreach_full: 4,          // "Preparar con IA" (5 capas + prep del coach)
  outreach_step: 2,          // un paso de campaña o un borrador de la Bandeja
  campaign_recommendation: 6,
  // «Investigar con IA» en Listas: verifica el puesto (Apollo + web), investiga
  // la empresa y propone el ángulo. El match de Apollo se cobra aparte como
  // enrich_email solo con la key de la plataforma.
  lead_research: 3,
  // «Búsqueda desde un brief» (Buscar): la IA lee el brief pegado o la página
  // del enlace (hasta 40.000 caracteres, sin búsqueda web) y arma los filtros
  // de Personas y de Empresas. Se devuelve si falla o el brief no trae criterios.
  brief_search: 3,
  // Nota BANT del traspaso al AE al agendar desde tu agenda (hilo + respuestas
  // de calificación + investigación previa). Agendar y los recordatorios no
  // cuestan: no hay IA.
  meeting_handoff: 3,
  // Contenido en LinkedIn (social selling), sin búsqueda web: el contexto
  // ya está en la base. Ideas con Haiku (~0.02 USD por tanda); el borrador
  // con el modelo por defecto, porque el texto se publica tal cual
  // (~0.06 USD con Sonnet).
  linkedin_ideas: 2,
  linkedin_post: 3,
  // Seguimiento de champions (Radar → champion_moves): búsqueda web de
  // respaldo cuando Apollo no ubica a la persona en su empresa (Haiku + 2
  // búsquedas, ~0.02 USD). El match de Apollo se cobra como enrich_email
  // solo con la key de la plataforma y solo si encontró a la persona.
  champion_web_check: 2,
  // Columnas IA en Listas: por fila investigada, también «No encontrado»
  // (la búsqueda se hizo igual); un error no se cobra. Con búsqueda web (~1–2 búsquedas con Haiku o Sonar,
  // ≤ 0.035 USD) o solo con los datos del contacto (sin web, ~0.003 USD).
  ai_column_cell: 2,
  ai_column_cell_basic: 1,

  // Campañas: 1 crédito por lead que entra a una campaña (cubre TODOS sus
  // envíos). Responder a mano desde la Bandeja no cuesta.
  campaign_lead: 1,
  inbox_reply: 0,
  // LinkedIn desde la cuenta propia (Unipile, 2026-10-17): 1 crédito por cada
  // invitación o mensaje que manda el motor (la plataforma paga Unipile por
  // cuenta conectada). Con Dripify no se cobra: lo paga el cliente allá.
  linkedin_send: 1,

  // Intelligence Hub (manual; el automático va incluido según el plan).
  intel_hub_item: 3,
  intel_hub_item_premium: 8,
  // Análisis de mercado fundacional (~8 búsquedas, salida larga; el primero
  // es gratis, el doble con un modelo premium de Claude).
  market_analysis: 8,

  // Radar.
  radar_run: 20,
  radar_run_demo: 5,
  radar_plan: 6,
  radar_detector_custom: 3,

  // Tendencias de outbound (manual).
  outreach_playbook: 10,

  // AI Sales Coach (por cada 10 minutos, redondeando hacia arriba) + reporte.
  coach_bot_block: 8,
  coach_local_block: 5,
  coach_report: 5,

  // Agente de voz IA (docs/AGENTE_DE_VOZ.md): por minuto conectado,
  // redondeando hacia arriba. Retell (~0.08 USD/min con voz y LLM) + el
  // operador (Twilio 0.04–0.075 USD/min a móviles de MX/CO/CL/PE/BR). Los
  // móviles de Argentina cuestan ~0.35 USD/min en el operador: tarifa propia.
  voice_minute: 6,
  voice_minute_ar: 18,
} as const;

/**
 * Créditos por minuto del dialer nativo (Twilio), por país de destino.
 * Cubre el minuto saliente (tarifa móvil o fija, la mayor de las dos), la
 * pierna del navegador, la grabación y la transcripción, con el costo en
 * ≤ ~40 % del valor (1 crédito ≈ 0.065 USD). Tarifas públicas de Twilio de
 * 2026-10 en docs/TELEFONIA.md. Un país fuera de la tabla no se marca.
 * Los conectores (CloudTalk, Aircall, Ringover) no cobran minutos: los paga
 * la cuenta del cliente.
 */
export const CALL_MINUTE_CREDITS: Record<string, number> = {
  MX: 3, // móvil 0.0473 / fijo 0.0160 USD
  CO: 4, // fijo 0.0700 / móvil 0.0377
  CL: 4, // móvil 0.0746 / fijo 0.0475
  PE: 7, // fijo 0.1651 / móvil 0.0740
  AR: 15, // móvil 0.3528 / fijo 0.0604
  BR: 4, // móvil 0.0663 / fijo 0.0310
  US: 2,
  CA: 2,
};

/** Minutos que se reservan al empezar una llamada nativa (tope de duración). */
export const CALL_RESERVE_MAX_MINUTES = 30;

/** Créditos de `seconds` segundos de llamada a `country` (minuto iniciado = minuto cobrado). */
export function callCost(country: string, seconds: number): number {
  const rate = CALL_MINUTE_CREDITS[country];
  if (!rate) return 0;
  const s = Math.max(0, Number(seconds) || 0);
  return s > 0 ? Math.ceil(s / 60) * rate : 0;
}

export type CreditAction = keyof typeof CREDIT_COSTS;

/** Tipos de detector del Radar según lo que cuesta correrlos 30 días. */
const RADAR_PEOPLE_KINDS = new Set(["leadership", "website_visitors", "champion_moves"]);
const RADAR_WEB_KINDS = new Set(["news", "tenders", "web_footprint"]);
const RADAR_PRESENCE_KINDS = new Set(["presence"]);

export const RADAR_MONTH_COST = {
  people: 10,     // búsqueda de personas en Apollo: 0 créditos de Apollo
  data: 30,       // 1 crédito de Apollo por cada 100 empresas por corrida
  data_per_extra_100: 10,
  web: 40,        // consultas de búsqueda web con IA
  presence: 60,   // Google Places
} as const;

/**
 * Radar a pedido (2026-12-08, decisión del dueño): los detectores ya no
 * corren solos; cada clic en «Buscar empresas nuevas» corre una vuelta de
 * cada detector encendido y cobra esto por detector, según lo que cuesta
 * correrlo una vez (USD aproximados por vuelta, con el motor recomendado):
 *   personas ~0 (Apollo sin créditos) · datos ~0,05–0,10 USD por cada 100
 *   empresas (Apollo) · web ~0,10 USD (5 consultas con búsqueda) ·
 *   Google Maps ~0,50 USD (hasta 15 consultas a Places).
 * Con Starter (97 USD / 1.500 créditos) un crédito vale ~0,065 USD, así que
 * cada vuelta deja margen. RADAR_MONTH_COST queda solo como referencia
 * histórica (lo usan tests de otros módulos).
 */
export const RADAR_SCAN_COST = {
  people: 1,
  data: 3,
  data_per_extra_100: 1,
  web: 5,
  presence: 10,
} as const;

/** Créditos de UNA vuelta de un detector (un clic en «Buscar empresas nuevas»). */
export function radarScanCost(kind: string, maxCompanies?: number | null): number {
  if (RADAR_PEOPLE_KINDS.has(kind)) return RADAR_SCAN_COST.people;
  if (RADAR_WEB_KINDS.has(kind)) return RADAR_SCAN_COST.web;
  if (RADAR_PRESENCE_KINDS.has(kind)) return RADAR_SCAN_COST.presence;
  const n = Number(maxCompanies) || 300;
  const extra = Math.max(0, Math.ceil((n - 300) / 100));
  return RADAR_SCAN_COST.data + extra * RADAR_SCAN_COST.data_per_extra_100;
}

/**
 * Cadencia mínima por tipo (horas). Lo que cuesta un detector depende de
 * cuántas veces corre en 30 días; el precio de arriba asume estos pisos.
 */
export function minCadenceHours(kind: string): number {
  if (RADAR_PRESENCE_KINDS.has(kind)) return 168;
  if (RADAR_WEB_KINDS.has(kind)) return 48;
  if (RADAR_PEOPLE_KINDS.has(kind)) return 1;
  return 72; // datos de Apollo: 1 crédito de Apollo por página por corrida
}

/** Créditos que cuesta un detector activo por cada período de 30 días. */
export function radarDetectorMonthCost(kind: string, maxCompanies?: number | null): number {
  if (RADAR_PEOPLE_KINDS.has(kind)) return RADAR_MONTH_COST.people;
  if (RADAR_WEB_KINDS.has(kind)) return RADAR_MONTH_COST.web;
  if (RADAR_PRESENCE_KINDS.has(kind)) return RADAR_MONTH_COST.presence;
  const n = Number(maxCompanies) || 300;
  const extra = Math.max(0, Math.ceil((n - 300) / 100));
  return RADAR_MONTH_COST.data + extra * RADAR_MONTH_COST.data_per_extra_100;
}

/** Bloques de 10 minutos, mínimo 1. */
export function coachBlocks(durationSeconds: number): number {
  const s = Math.max(0, Number(durationSeconds) || 0);
  return Math.max(1, Math.ceil(s / 600));
}

/** Cobro total de una reunión del coach al cerrarla. */
export function coachMeetingCost(mode: "bot" | "local", durationSeconds: number): number {
  const block = mode === "bot" ? CREDIT_COSTS.coach_bot_block : CREDIT_COSTS.coach_local_block;
  return CREDIT_COSTS.coach_report + block * coachBlocks(durationSeconds);
}

/** Minutos que se cobran de una llamada del agente de voz: hacia arriba, 0 si no conectó. */
export function voiceMinutes(durationSeconds: number): number {
  const s = Math.max(0, Number(durationSeconds) || 0);
  return s > 0 ? Math.ceil(s / 60) : 0;
}

/** Créditos por minuto según el país del número al que se llama (ISO-2). */
export function voiceMinuteCost(country: string | null | undefined): number {
  return String(country ?? "").toUpperCase() === "AR" ? CREDIT_COSTS.voice_minute_ar : CREDIT_COSTS.voice_minute;
}

/** Cobro de una llamada del agente de voz al terminar. */
export function voiceCallCost(country: string | null | undefined, durationSeconds: number): number {
  return voiceMinutes(durationSeconds) * voiceMinuteCost(country);
}

/**
 * Cuántas personas de una respuesta de /people/match o /people/bulk_match se
 * cobran. Como Apollo: solo lo que devolvió dato. Con email, la persona tiene
 * que traer un correo real (Apollo devuelve "email_not_unlocked@domain.com"
 * cuando no lo reveló); con teléfono basta el match, porque el número llega
 * después por el webhook y Apollo ya cobró la búsqueda.
 */
export function apolloBillableCount(
  endpoint: string,
  // deno-lint-ignore no-explicit-any
  response: any,
  phone: boolean,
): number {
  const people = endpoint === "/people/bulk_match"
    ? (Array.isArray(response?.matches) ? response.matches : [])
    : [response?.person];
  return people.filter((p: { email?: unknown } | null | undefined) => {
    if (!p || typeof p !== "object") return false;
    if (phone) return true;
    const email = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
    return !!email && !email.startsWith("email_not_unlocked");
  }).length;
}
