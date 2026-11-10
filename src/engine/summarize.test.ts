import { SUMMARY_SYSTEM, summarizeMessages, transcriptOf } from "./summarize";
import type { ChatRequest, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "./types";

const cfg: ProviderConfig = { id: "p", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] };

const msg = (role: Message["role"], text: string, extra: Message["parts"] = []): Message => ({
  id: `${role}-${text.slice(0, 5)}`,
  conversationId: "c",
  role,
  createdAt: 1,
  parts: [{ type: "text", text }, ...extra],
});

function adapter(events: StreamEvent[]): ProviderAdapter & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    kind: "ollama",
    requests,
    listModels: async () => [],
    async *chat(_c, _k, req) {
      requests.push(req);
      for (const e of events) yield e;
    },
  };
}

test("transcript labels roles, omits reasoning and shortens long messages evenly", () => {
  const ms = [
    msg("user", "Hello"),
    { ...msg("assistant", "Hi"), parts: [{ type: "reasoning" as const, text: "HIDDEN" }, { type: "text" as const, text: "Hi" }] },
  ];
  expect(transcriptOf(ms, 10_000)).toBe("User: Hello\n\nAssistant: Hi");
  const long = transcriptOf([msg("user", "x".repeat(5000)), msg("assistant", "y".repeat(5000))], 1000);
  expect(long.length).toBeLessThan(1300);
  expect(long).toContain("[…]");
});

test("the transcript stays within its character budget even with many messages", () => {
  const many = Array.from({ length: 100 }, (_, i) => msg(i % 2 ? "assistant" : "user", "x".repeat(100)));
  const out = transcriptOf(many, 1000);
  expect(out.length).toBeLessThanOrEqual(1000);
  expect(out).toContain("[…]");
});

test("asks the target model for a summary with the previous one folded in, thinking off", async () => {
  const a = adapter([
    { type: "reasoning", delta: "hmm" },
    { type: "text", delta: " The user is planning " },
    { type: "text", delta: "a trip. " },
    { type: "done", finishReason: "stop" },
  ]);
  const out = await summarizeMessages(
    { adapter: a, cfg, modelId: "qwen3", params: { numCtx: 8192, keepAlive: "10m", reasoning: true } },
    [msg("user", "Plan my trip to Rome"), msg("assistant", "Sure")],
    "Earlier: user likes museums.",
    new AbortController().signal,
    300,
  );
  expect(out).toBe("The user is planning a trip.");
  const req = a.requests[0];
  expect(req).toMatchObject({ model: "qwen3", system: SUMMARY_SYSTEM, maxTokens: 300, numCtx: 8192, keepAlive: "10m", reasoning: false });
  const text = (req.messages[0].parts[0] as { text: string }).text;
  expect(text).toContain("Earlier: user likes museums.");
  expect(text).toContain("User: Plan my trip to Rome");
});

test("does not mention thinking for models that don't think; throws on errors and empty output", async () => {
  const ok = adapter([{ type: "text", delta: "S" }]);
  await summarizeMessages({ adapter: ok, cfg, modelId: "m" }, [msg("user", "x")], undefined, new AbortController().signal, 100);
  expect(ok.requests[0].reasoning).toBeUndefined();
  await summarizeMessages({ adapter: ok, cfg: { ...cfg, kind: "openai", flavor: "llamacpp" }, modelId: "m" }, [msg("user", "x")], undefined, new AbortController().signal, 100);
  expect(ok.requests[1].reasoning).toBe(false);

  const bad = adapter([{ type: "error", message: "model not found" }]);
  await expect(summarizeMessages({ adapter: bad, cfg, modelId: "m" }, [msg("user", "x")], undefined, new AbortController().signal, 100)).rejects.toThrow(
    "model not found",
  );
  const empty = adapter([{ type: "text", delta: "  " }]);
  await expect(summarizeMessages({ adapter: empty, cfg, modelId: "m" }, [msg("user", "x")], undefined, new AbortController().signal, 100)).rejects.toThrow(/empty/);
});
