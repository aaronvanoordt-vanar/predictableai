import { assertAlmostEquals, assertEquals } from "jsr:@std/assert";
import { costUsd, usageFromResponse } from "./llm-pricing.ts";

Deno.test("Claude: tokens, cache and web searches", () => {
  const u = usageFromResponse("claude", {
    usage: {
      input_tokens: 100_000, output_tokens: 2_000,
      cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: 3 },
    },
  });
  assertEquals(u.web_searches, 3);
  // Haiku 4.5: 0.1 + 0.01 + 0.001 + 3 × 0.01
  assertAlmostEquals(costUsd("claude", "claude-haiku-4-5", u), 0.141, 1e-9);
});

Deno.test("Claude: unknown model is priced at the most expensive in its family", () => {
  const u = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, web_searches: 0 };
  assertEquals(costUsd("claude", "claude-sonnet-9-20990101", u), 3);
  assertEquals(costUsd("claude", "claude-mystery", u), 10);
});

Deno.test("OpenAI: cached tokens are not double-counted; web_search_call counts", () => {
  const u = usageFromResponse("openai", {
    usage: { input_tokens: 1_000_000, output_tokens: 0, input_tokens_details: { cached_tokens: 400_000 } },
    output: [{ type: "web_search_call" }, { type: "message" }],
  });
  assertEquals(u.input_tokens, 600_000);
  assertEquals(u.web_searches, 1);
  assertAlmostEquals(costUsd("openai", "gpt-5", u), 0.75 + 0.05 + 0.01, 1e-9);
});

Deno.test("Perplexity: the provider's cost wins; otherwise tokens + request fee", () => {
  const withCost = usageFromResponse("perplexity", { usage: { prompt_tokens: 10, completion_tokens: 10, cost: { total_cost: 0.0123 } } });
  assertEquals(costUsd("perplexity", "sonar", withCost), 0.0123);
  const noCost = usageFromResponse("perplexity", { usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } });
  assertAlmostEquals(costUsd("perplexity", "sonar", noCost), 1.005, 1e-9);
});
