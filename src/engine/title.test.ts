import { cleanTitle, fallbackTitle, generateTitle } from "./title";
import type { ProviderAdapter, ProviderConfig, StreamEvent } from "./types";

const cfg: ProviderConfig = {
  id: "p",
  kind: "openai",
  name: "x",
  baseUrl: "http://x",
  hasApiKey: false,
  enabled: true,
  models: [],
};

function adapterYielding(events: StreamEvent[]): ProviderAdapter & { requests: unknown[] } {
  const requests: unknown[] = [];
  return {
    kind: "openai",
    requests,
    listModels: async () => [],
    async *chat(_cfg, _key, req) {
      requests.push(req);
      for (const e of events) yield e;
    },
  };
}

test("cleanTitle strips quotes, trailing punctuation, 'Title:' prefix and caps words", () => {
  expect(cleanTitle('"Rust Borrow Checker Basics."')).toBe("Rust Borrow Checker Basics");
  expect(cleanTitle("Title: Planning a trip to Japan next spring, on a budget")).toBe(
    "Planning a trip to Japan next",
  );
  expect(cleanTitle("   ")).toBe("");
});

test("fallbackTitle uses the first 40 chars of the user text", () => {
  expect(fallbackTitle("hello world")).toBe("hello world");
  expect(fallbackTitle("a".repeat(60))).toBe("a".repeat(40) + "…");
  expect(fallbackTitle("   ")).toBe("New chat");
});

test("generateTitle asks the model without tools and cleans the reply", async () => {
  const a = adapterYielding([{ type: "text", delta: '"Why the sky ' }, { type: "text", delta: 'is blue."' }, { type: "done", finishReason: "stop" }]);
  const title = await generateTitle(a, cfg, undefined, "m", "why is the sky blue?", new AbortController().signal);
  expect(title).toBe("Why the sky is blue");
  const req = a.requests[0] as { tools?: unknown; model: string; maxTokens?: number };
  expect(req.tools).toBeUndefined();
  expect(req.model).toBe("m");
  expect(req.maxTokens).toBeLessThanOrEqual(64);
});

test("generateTitle falls back on error or empty output", async () => {
  const err = adapterYielding([{ type: "error", message: "nope" }]);
  expect(await generateTitle(err, cfg, undefined, "m", "explain monads", new AbortController().signal)).toBe("explain monads");
  const empty = adapterYielding([{ type: "done", finishReason: "stop" }]);
  expect(await generateTitle(empty, cfg, undefined, "m", "explain monads", new AbortController().signal)).toBe("explain monads");
});

test("generateTitle turns reasoning off for thinking models (and leaves it unset otherwise)", async () => {
  const a = adapterYielding([{ type: "text", delta: "Sky colour" }, { type: "done", finishReason: "stop" }]);
  await generateTitle(a, cfg, undefined, "m", "why is the sky blue?", new AbortController().signal, { numCtx: 8192, reasoning: true });
  await generateTitle(a, cfg, undefined, "m", "why is the sky blue?", new AbortController().signal, { numCtx: 8192 });
  expect((a.requests[0] as { reasoning?: unknown; numCtx?: number }).reasoning).toBe(false);
  expect((a.requests[0] as { numCtx?: number }).numCtx).toBe(8192);
  expect("reasoning" in (a.requests[1] as object)).toBe(false);
});

test("generateTitle on llama.cpp always turns thinking off (it can't tell whether the model thinks)", async () => {
  const a = adapterYielding([{ type: "text", delta: "Sky colour" }, { type: "done", finishReason: "stop" }]);
  await generateTitle(a, { ...cfg, kind: "openai", flavor: "llamacpp" }, undefined, "m", "why is the sky blue?", new AbortController().signal);
  expect((a.requests[0] as { reasoning?: unknown }).reasoning).toBe(false);
});
