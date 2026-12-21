import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { parseSharedContacts, sharedContactText } from "./shared-contact.ts";

Deno.test("Meta: contacts[] con nombre y teléfono", () => {
  const t = sharedContactText([{ name: { formatted_name: "Miguel Balderas" }, phones: [{ phone: "+52 55 1234 5678", wa_id: "525512345678" }] }]);
  assertEquals(t, "👤 Miguel Balderas · +525512345678");
});

Deno.test("Meta: varios contactos, sin repetir", () => {
  const c = { name: { formatted_name: "Ana" }, phones: [{ wa_id: "5491122334455" }] };
  assertEquals(parseSharedContacts([c, c]), [{ name: "Ana", phones: ["+5491122334455"] }]);
});

Deno.test("sin datos: etiqueta de siempre", () => {
  assertEquals(sharedContactText(null, "", {}), "👤 Contacto");
});
