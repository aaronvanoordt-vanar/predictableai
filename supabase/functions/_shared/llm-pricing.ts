// supabase/functions/_shared/llm-pricing.ts
// ─────────────────────────────────────────────────────────────────────────────
// Precio en USD de una llamada a un motor de IA, a partir del `usage` que
// devuelve cada proveedor. Lo usa _shared/llm.ts para registrar el costo real
// de cada llamada en public.llm_usage (2026-12-08, control de costos).
//
// Precios de lista por millón de tokens (revisados 2026-12-08). Si un
// proveedor cambia sus precios, se actualizan aquí y nada más. Un modelo que
// no está en la tabla se cobra con el precio más caro de su familia, para
// nunca subestimar el gasto.
// ─────────────────────────────────────────────────────────────────────────────

export interface ModelPrice {
  /** USD por millón de tokens de entrada. */
  input: number;
  /** USD por millón de tokens de salida. */
  output: number;
}

/** Claude: lectura de caché = 0,1× entrada, escritura = 1,25× entrada. */
export const CLAUDE_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-5-5": { input: 4, output: 20 },
};
/** Búsqueda web de Claude: 10 USD por cada 1.000 búsquedas. */
export const CLAUDE_WEB_SEARCH_USD = 0.01;

export const OPENAI_PRICES: Record<string, ModelPrice> = {
  "gpt-5": { input: 1.25, output: 10 },
  "gpt-5-mini": { input: 0.25, output: 2 },
  "gpt-5-nano": { input: 0.05, output: 0.4 },
  "gpt-4o": { input: 2.5, output: 10 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1": { input: 2, output: 8 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
};
/** Herramienta web_search de OpenAI: 10 USD por cada 1.000 llamadas. */
export const OPENAI_WEB_SEARCH_USD = 0.01;

/** Perplexity cobra tokens + una tarifa por pedido (contexto de búsqueda bajo). */
export const PERPLEXITY_PRICES: Record<string, ModelPrice & { request: number }> = {
  "sonar": { input: 1, output: 1, request: 0.005 },
  "sonar-pro": { input: 3, output: 15, request: 0.006 },
  "sonar-reasoning": { input: 1, output: 5, request: 0.005 },
  "sonar-reasoning-pro": { input: 2, output: 8, request: 0.006 },
};

export interface UsageNumbers {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  web_searches: number;
  /** Costo que informó el propio proveedor (Perplexity lo manda en `usage.cost`). */
  provider_cost_usd?: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function claudePrice(model: string): ModelPrice {
  if (CLAUDE_PRICES[model]) return CLAUDE_PRICES[model];
  // Ids con sufijo de fecha o variantes nuevas: por familia, el más caro.
  if (/haiku/i.test(model)) return CLAUDE_PRICES["claude-haiku-4-5"];
  if (/sonnet/i.test(model)) return CLAUDE_PRICES["claude-sonnet-4-6"];
  return { input: 10, output: 50 }; // opus / fable / desconocido
}

function openaiPrice(model: string): ModelPrice {
  if (OPENAI_PRICES[model]) return OPENAI_PRICES[model];
  const base = Object.keys(OPENAI_PRICES).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
  return base ? OPENAI_PRICES[base] : OPENAI_PRICES["gpt-5"];
}

function perplexityPrice(model: string) {
  return PERPLEXITY_PRICES[model] ?? PERPLEXITY_PRICES["sonar-pro"];
}

/** Lee el `usage` de la respuesta cruda de cada proveedor. */
// deno-lint-ignore no-explicit-any
export function usageFromResponse(engine: string, data: any): UsageNumbers {
  const u = data?.usage ?? {};
  if (engine === "claude") {
    return {
      input_tokens: num(u.input_tokens),
      output_tokens: num(u.output_tokens),
      cache_read_tokens: num(u.cache_read_input_tokens),
      cache_write_tokens: num(u.cache_creation_input_tokens),
      web_searches: num(u.server_tool_use?.web_search_requests),
    };
  }
  if (engine === "openai") {
    const items = Array.isArray(data?.output) ? data.output : [];
    const searches = items.filter((i: { type?: string }) => i?.type === "web_search_call").length;
    const cached = num(u.input_tokens_details?.cached_tokens);
    return {
      input_tokens: Math.max(0, num(u.input_tokens) - cached),
      output_tokens: num(u.output_tokens),
      cache_read_tokens: cached,
      cache_write_tokens: 0,
      web_searches: searches,
    };
  }
  // Perplexity (formato OpenAI chat completions).
  const providerCost = num(u.cost?.total_cost);
  return {
    input_tokens: num(u.prompt_tokens),
    output_tokens: num(u.completion_tokens) + num(u.reasoning_tokens),
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    web_searches: 1,
    ...(providerCost > 0 ? { provider_cost_usd: providerCost } : {}),
  };
}

/** Costo en USD de una llamada. */
export function costUsd(engine: string, model: string, u: UsageNumbers): number {
  const M = 1_000_000;
  if (engine === "claude") {
    const p = claudePrice(model);
    return (u.input_tokens * p.input + u.output_tokens * p.output +
      u.cache_read_tokens * p.input * 0.1 + u.cache_write_tokens * p.input * 1.25) / M +
      u.web_searches * CLAUDE_WEB_SEARCH_USD;
  }
  if (engine === "openai") {
    const p = openaiPrice(model);
    return (u.input_tokens * p.input + u.output_tokens * p.output + u.cache_read_tokens * p.input * 0.1) / M +
      u.web_searches * OPENAI_WEB_SEARCH_USD;
  }
  if (u.provider_cost_usd && u.provider_cost_usd > 0) return u.provider_cost_usd;
  const p = perplexityPrice(model);
  return (u.input_tokens * p.input + u.output_tokens * p.output) / M + p.request;
}
