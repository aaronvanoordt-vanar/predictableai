import { assertEquals } from "jsr:@std/assert@1";
import { defaultEmailAccount, emailAccountsFromConfig, withPreferredDefault } from "./apollo-auth.ts";

const list = [
  { id: "a", email: "a@x.com", default: true, active: true },
  { id: "b", email: "b@x.com", default: false, active: true },
];

Deno.test("buzón elegido por el usuario manda sobre el predeterminado de Apollo", () => {
  assertEquals(defaultEmailAccount(withPreferredDefault(list, "b"))?.id, "b");
});

Deno.test("un id que ya no existe se ignora", () => {
  assertEquals(defaultEmailAccount(withPreferredDefault(list, "zzz"))?.id, "a");
  assertEquals(defaultEmailAccount(withPreferredDefault(list, ""))?.id, "a");
});

Deno.test("emailAccountsFromConfig aplica default_email_account_id", () => {
  const accs = emailAccountsFromConfig({ email_accounts: list, default_email_account_id: "b" });
  assertEquals(defaultEmailAccount(accs)?.email, "b@x.com");
});

Deno.test("classifyPlatformHealth: missing key, accepted, rejected and unknown", async () => {
  const { classifyPlatformHealth } = await import("./apollo-auth.ts");
  const now = new Date("2026-12-09T00:00:00Z");
  const missing = classifyPlatformHealth(false, null, now);
  if (missing.available || missing.ok !== false || missing.reason !== "missing") throw new Error("missing");
  const ok = classifyPlatformHealth(true, 200, now);
  if (!ok.available || ok.ok !== true || ok.reason) throw new Error("ok");
  for (const st of [401, 403]) {
    const bad = classifyPlatformHealth(true, st, now);
    if (bad.ok !== false || bad.reason !== "rejected") throw new Error("rejected " + st);
  }
  // Saturado, caído o sin respuesta: no se sabe, así que no se bloquea.
  for (const st of [429, 500, null]) {
    const unk = classifyPlatformHealth(true, st, now);
    if (unk.ok !== null || unk.reason !== "unreachable") throw new Error("unknown " + st);
  }
});
