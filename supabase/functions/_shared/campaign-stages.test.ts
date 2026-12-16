// deno test supabase/functions/_shared/campaign-stages.test.ts --allow-read
//
// Fija js/campaign-stages.js (el archivo del navegador, cargado tal cual):
// etapa de cada lead, desde dónde sigue un lead que terminó y las variables
// del mensaje en bloque. El grafo se recorre con el espejo TS de campaign-flow.

import { assertEquals } from "jsr:@std/assert@1";
import * as L from "./campaign-flow.ts";

const root = new URL("../../../", import.meta.url);
// deno-lint-ignore no-explicit-any
const win: any = {};
new Function("window", Deno.readTextFileSync(new URL("js/campaign-stages.js", root)))(win);
const S = win.campaignStages;

const act = (id: string, channel = "linkedin_message") => ({ id, type: "action", channel, delay: { mode: "after_prev", days: 1, hours: 0 }, content: { kind: "custom", body: "Hola" }, settings: {} });

Deno.test("stageOf: la etapa más avanzada, sin contar envíos fallidos", () => {
  assertEquals(S.stageOf({ status: "active" }, []), "pending");
  assertEquals(S.stageOf({ status: "active" }, [{ type: "connection_sent" }]), "invited");
  assertEquals(S.stageOf({ status: "active", linkedin_connected_at: "2026-12-01" }, [{ type: "connection_sent" }]), "connected");
  assertEquals(S.stageOf({ status: "completed" }, [{ type: "connection_accepted" }, { type: "sent" }]), "messaged");
  assertEquals(S.stageOf({ status: "completed" }, [{ type: "sent" }, { type: "read" }]), "seen");
  assertEquals(S.stageOf({ status: "completed", replied_at: "x" }, [{ type: "sent" }]), "replied");
  assertEquals(S.stageOf({ status: "unsubscribed" }, [{ type: "sent" }]), "optout");
  assertEquals(S.stageOf({ status: "active" }, [{ type: "failed", provider_message_id: "m1" }, { type: "sent", provider_message_id: "m1" }]), "pending");
});

Deno.test("continueTarget: lo agregado al final, o el paso donde se detuvo", () => {
  const flow = L.normalize({ nodes: [act("a", "linkedin_connect"), act("b"), act("c")] });
  const done = { status: "completed", stop_reason: S.NATURAL_END, next_node_id: "b" };
  assertEquals(S.continueTarget(done, flow, L)?.id, "c");
  assertEquals(S.hasNewSteps(done, flow, L), true);
  const atEnd = { status: "completed", stop_reason: S.NATURAL_END, next_node_id: "c" };
  assertEquals(S.continueTarget(atEnd, flow, L), null);
  const stopped = { status: "completed", stop_reason: "Detenido a mano.", next_node_id: "b" };
  assertEquals(S.continueTarget(stopped, flow, L)?.id, "b");
  assertEquals(S.hasNewSteps(stopped, flow, L), false);
  assertEquals(S.continueTarget({ ...done, replied_at: "x" }, flow, L), null);
  assertEquals(S.continueTarget({ ...done, status: "active" }, flow, L), null);
  assertEquals(S.continueTarget({ ...done, next_node_id: "zz" }, flow, L), null);
});

Deno.test("continueTarget: desde el final de una rama sigue después de la condición", () => {
  const flow = L.normalize({ nodes: [act("a", "linkedin_connect"), { id: "k", type: "condition", check: "linkedin_connected", delay: { mode: "after_prev", days: 1, hours: 0 }, yes: [act("y")], no: [] }, act("z")] });
  assertEquals(S.continueTarget({ status: "completed", stop_reason: S.NATURAL_END, next_node_id: "y" }, flow, L)?.id, "z");
});

Deno.test("fillVars: un dato que falta se informa, no se deja en blanco", () => {
  assertEquals(S.fillVars("Hola {{nombre}} de {{empresa}}", { name: "Elio Flores", company: "Terpel" }), { text: "Hola Elio de Terpel", missing: [] });
  assertEquals(S.fillVars("Hola {{ first_name }}, {{cargo}}", { first_name: "Ana" }).missing, ["cargo"]);
  assertEquals(S.fillVars("{{otra}} queda igual", {}).text, "{{otra}} queda igual");
});
