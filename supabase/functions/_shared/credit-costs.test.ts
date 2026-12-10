// deno test --allow-read _shared/credit-costs.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import {
  apolloBillableCount, CALL_MINUTE_CREDITS, callCost, coachMeetingCost, CREDIT_COSTS, minCadenceHours, radarDetectorMonthCost, radarScanCost, voiceCallCost, voiceMinutes,
} from "./credit-costs.ts";

Deno.test("js/credit-costs.js es espejo del tarifario que cobran las edge functions", async () => {
  const js = await Deno.readTextFile(new URL("../../../js/credit-costs.js", import.meta.url));
  const shown: Record<string, number> = {};
  for (const m of js.matchAll(/^\s*(\w+):\s*\{\s*credits:\s*(\d+)/gm)) shown[m[1]] = Number(m[2]);
  // clave de la UI → lo que se cobra
  const expected: Record<string, number> = {
    intel_hub_item: CREDIT_COSTS.intel_hub_item,
    intel_hub_item_premium: CREDIT_COSTS.intel_hub_item_premium,
    intel_hub_refresh: CREDIT_COSTS.intel_hub_item,
    market_analysis: CREDIT_COSTS.market_analysis,
    radar_run: CREDIT_COSTS.radar_run,
    radar_run_demo: CREDIT_COSTS.radar_run_demo,
    radar_plan: CREDIT_COSTS.radar_plan,
    radar_detector_custom: CREDIT_COSTS.radar_detector_custom,
    radar_scan: radarScanCost("news"),
    outreach_message: CREDIT_COSTS.outreach_step,
    outreach_full: CREDIT_COSTS.outreach_full,
    campaign_recommendation: CREDIT_COSTS.campaign_recommendation,
    lead_research: CREDIT_COSTS.lead_research,
    brief_search: CREDIT_COSTS.brief_search,
    meeting_handoff: CREDIT_COSTS.meeting_handoff,
    linkedin_ideas: CREDIT_COSTS.linkedin_ideas,
    linkedin_post: CREDIT_COSTS.linkedin_post,
    champion_web_check: CREDIT_COSTS.champion_web_check,
    ai_column_cell: CREDIT_COSTS.ai_column_cell,
    ai_column_cell_basic: CREDIT_COSTS.ai_column_cell_basic,
    outreach_playbook: CREDIT_COSTS.outreach_playbook,
    campaign_send: CREDIT_COSTS.campaign_lead,
    linkedin_send: CREDIT_COSTS.linkedin_send,
    enrich_email: CREDIT_COSTS.enrich_email,
    enrich_phone: CREDIT_COSTS.enrich_phone,
    registry_search_br: CREDIT_COSTS.registry_search_br,
    registry_lookup_br: CREDIT_COSTS.registry_lookup_br,
    enrich_company_search: CREDIT_COSTS.enrich_company_search,
    enrich_email_waterfall: CREDIT_COSTS.enrich_email_waterfall,
    enrich_phone_waterfall: CREDIT_COSTS.enrich_phone_waterfall,
    email_verify: CREDIT_COSTS.email_verify,
    coach_meeting: CREDIT_COSTS.coach_local_block,
    coach_bot_block: CREDIT_COSTS.coach_bot_block,
    call_minute: CALL_MINUTE_CREDITS.MX,
    voice_minute: CREDIT_COSTS.voice_minute,
    voice_minute_ar: CREDIT_COSTS.voice_minute_ar,
  };
  assertEquals(shown, expected);
});

Deno.test("js/campaign-flow.js usa los mismos precios por mensaje IA y por lead", async () => {
  const js = await Deno.readTextFile(new URL("../../../js/campaign-flow.js", import.meta.url));
  const ai = js.match(/AI_MESSAGE_CREDITS\s*=\s*(\d+)/);
  const lead = js.match(/[^_]LEAD_CREDITS\s*=\s*(\d+)/);
  const li = js.match(/LINKEDIN_SEND_CREDITS\s*=\s*(\d+)/);
  assertEquals(Number(li?.[1]), CREDIT_COSTS.linkedin_send);
  assertEquals(Number(ai?.[1]), CREDIT_COSTS.outreach_step);
  assertEquals(Number(lead?.[1]), CREDIT_COSTS.campaign_lead);
});

Deno.test("radarScanCost: una vuelta a pedido por tipo y alcance", () => {
  assertEquals(radarScanCost("leadership"), 1);
  assertEquals(radarScanCost("champion_moves"), 1);
  assertEquals(radarScanCost("news"), 5);
  assertEquals(radarScanCost("web_footprint"), 5);
  assertEquals(radarScanCost("presence"), 10);
  assertEquals(radarScanCost("hiring", 300), 3);
  assertEquals(radarScanCost("funding", 1000), 10);
  assertEquals(radarScanCost("public_registry"), 3);
});

Deno.test("radarDetectorMonthCost por tipo y alcance", () => {
  assertEquals(radarDetectorMonthCost("leadership"), 10);
  assertEquals(radarDetectorMonthCost("website_visitors", 1000), 10);
  assertEquals(radarDetectorMonthCost("news"), 40);
  assertEquals(radarDetectorMonthCost("web_footprint"), 40);
  assertEquals(radarDetectorMonthCost("tenders"), 40);
  assertEquals(radarDetectorMonthCost("presence"), 60);
  assertEquals(radarDetectorMonthCost("hiring", 300), 30);
  assertEquals(radarDetectorMonthCost("hiring", 301), 40);
  assertEquals(radarDetectorMonthCost("funding", 1000), 100);
  assertEquals(radarDetectorMonthCost("growth", 50), 30);
  assertEquals(radarDetectorMonthCost("technographics", null), 30);
  assertEquals(radarDetectorMonthCost("public_registry"), 30);
});

Deno.test("minCadenceHours: pisos que asume el precio", () => {
  assertEquals(minCadenceHours("presence"), 168);
  assertEquals(minCadenceHours("news"), 48);
  assertEquals(minCadenceHours("web_footprint"), 48);
  assertEquals(minCadenceHours("hiring"), 72);
  assertEquals(minCadenceHours("website_visitors"), 1);
});

Deno.test("coachMeetingCost: reporte + bloques de 10 min, mínimo uno", () => {
  assertEquals(coachMeetingCost("bot", 0), 13);
  assertEquals(coachMeetingCost("bot", 600), 13);
  assertEquals(coachMeetingCost("bot", 601), 21);
  assertEquals(coachMeetingCost("bot", 3600), 53);
  assertEquals(coachMeetingCost("local", 1800), 20);
});

Deno.test("apolloBillableCount cobra solo lo que Apollo encontró", () => {
  assertEquals(apolloBillableCount("/people/match", { person: { email: "a@b.com" } }, false), 1);
  assertEquals(apolloBillableCount("/people/match", { person: { email: "email_not_unlocked@domain.com" } }, false), 0);
  assertEquals(apolloBillableCount("/people/match", { person: null }, false), 0);
  assertEquals(apolloBillableCount("/people/match", { person: { email: null } }, true), 1);
  assertEquals(apolloBillableCount("/people/bulk_match", {
    matches: [{ email: "x@y.com" }, null, { email: "" }, { email: "z@y.com" }],
  }, false), 2);
  assertEquals(apolloBillableCount("/people/bulk_match", { matches: [{}, null, {}] }, true), 2);
});

Deno.test("js/credit-costs.js espeja los créditos por minuto de cada país", async () => {
  const js = await Deno.readTextFile(new URL("../../../js/credit-costs.js", import.meta.url));
  const m = js.match(/CALL_MINUTE_CREDITS\s*=\s*\{([^}]*)\}/);
  const shown: Record<string, number> = {};
  for (const p of (m?.[1] ?? "").matchAll(/(\w+):\s*(\d+)/g)) shown[p[1]] = Number(p[2]);
  assertEquals(shown, CALL_MINUTE_CREDITS);
});

Deno.test("callCost: minuto iniciado = minuto cobrado; país sin tarifa = 0", () => {
  assertEquals(callCost("MX", 0), 0);
  assertEquals(callCost("MX", 1), 3);
  assertEquals(callCost("MX", 60), 3);
  assertEquals(callCost("MX", 61), 6);
  assertEquals(callCost("AR", 125), 45);
  assertEquals(callCost("ZZ", 600), 0);
});

Deno.test("voiceCallCost: minutos conectados hacia arriba, tarifa propia para Argentina", () => {
  assertEquals(voiceMinutes(0), 0);
  assertEquals(voiceMinutes(1), 1);
  assertEquals(voiceMinutes(60), 1);
  assertEquals(voiceMinutes(61), 2);
  assertEquals(voiceCallCost("MX", 0), 0);
  assertEquals(voiceCallCost("MX", 150), 18);
  assertEquals(voiceCallCost("co", 59), 6);
  assertEquals(voiceCallCost("AR", 61), 36);
  assertEquals(voiceCallCost(null, 60), 6);
});
