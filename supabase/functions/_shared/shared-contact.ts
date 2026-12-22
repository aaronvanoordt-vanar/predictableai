// Tarjeta de contacto que el lead comparte por WhatsApp («te paso a mi
// compañero»): Meta la manda en `contacts[]` (name + phones). Nunca inventa:
// sin nombre ni número devuelve "👤 Contacto".
// deno test: shared-contact.test.ts

type Json = Record<string, any>;

export interface SharedContact { name: string; phones: string[] }

const LABEL = "👤 Contacto";

function phoneOf(v: unknown): string {
  const s = String(v ?? "").trim();
  const d = s.replace(/\D/g, "");
  if (d.length < 7) return "";
  return s.startsWith("+") ? `+${d}` : d.length >= 10 ? `+${d}` : d;
}

function fromObject(c: Json): SharedContact | null {
  if (!c || typeof c !== "object") return null;
  const n = c.name;
  const name = String(
    (typeof n === "string" ? n : n?.formatted_name ?? [n?.first_name, n?.last_name].filter(Boolean).join(" ")) ||
      c.formatted_name || c.displayName || c.fullName || c.full_name || c.first_name || "",
  ).trim();
  const raw: unknown[] = [];
  for (const p of Array.isArray(c.phones) ? c.phones : []) raw.push(p?.wa_id ?? p?.phone ?? p?.number ?? p);
  for (const k of ["phone", "number", "wa_id", "waId", "tel"]) if (c[k]) raw.push(c[k]);
  const phones = [...new Set(raw.map(phoneOf).filter(Boolean))];
  return name || phones.length ? { name, phones } : null;
}

/** Contactos compartidos de un mensaje de Meta (`contacts[]`). */
export function parseSharedContacts(...sources: unknown[]): SharedContact[] {
  const out: SharedContact[] = [];
  for (const src of sources) {
    for (const c of Array.isArray(src) ? src : []) {
      const parsed = fromObject(c as Json);
      if (parsed) out.push(parsed);
    }
  }
  const seen = new Set<string>();
  return out.filter((c) => { const k = `${c.name}|${c.phones.join(",")}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Texto de la burbuja: «👤 Miguel Balderas · +52 55 …»; sin datos, la etiqueta de siempre. */
export function sharedContactText(...sources: unknown[]): string {
  const list = parseSharedContacts(...sources);
  if (!list.length) return LABEL;
  return list.slice(0, 5).map((c) => `👤 ${[c.name, c.phones.join(" / ")].filter(Boolean).join(" · ")}`).join("\n");
}
