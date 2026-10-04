import { foldSystemIntoFirstUser, runTurn, MAX_TOOL_ROUNDS, type RunnerDeps } from "./runner";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import type { ChatRequest, Conversation, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "./types";
import type { Tool } from "./tools/types";

const conv: Conversation = {
  id: "c",
  title: "New chat",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p",
  modelId: "m",
  pinned: false,
  archived: false,
};

const cfg = (models: ProviderConfig["models"] = []): ProviderConfig => ({
  id: "p",
  kind: "openai",
  name: "Fake",
  baseUrl: "http://x",
  hasApiKey: false,
  enabled: true,
  models,
});

const userMsg = (text: string, extra: Message["parts"] = []): Message => ({
  id: "u1",
  conversationId: "c",
  role: "user",
  createdAt: 10,
  parts: [{ type: "text", text }, ...extra],
});

type Script = StreamEvent[] | (() => AsyncIterable<StreamEvent>);

/** Adapter that replays one script per chat() call and records every request. */
function fakeAdapter(scripts: Script[]): ProviderAdapter & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let call = 0;
  return {
    kind: "openai",
    requests,
    listModels: async () => [],
    async *chat(_cfg, _key, req) {
      requests.push(req);
      const s = scripts[Math.min(call++, scripts.length - 1)];
      if (typeof s === "function") yield* s();
      else for (const e of s) yield e;
    },
  };
}

const echoTool: Tool & { calls: unknown[] } = {
  calls: [],
  definition: { name: "web_search", description: "search", parameters: { type: "object", properties: { query: { type: "string" } } } },
  async run(args) {
    echoTool.calls.push(args);
    return `results for ${String(args.query)}`;
  },
};

function makeDeps(adapter: ProviderAdapter, overrides: Partial<RunnerDeps> = {}) {
  const assistantUpdates: Message[] = [];
  const toolMessages: Message[] = [];
  const persisted: Message[] = [];
  let ids = 0;
  const deps: RunnerDeps = {
    adapter,
    cfg: cfg(),
    apiKey: undefined,
    settings: DEFAULT_SETTINGS,
    conv,
    messages: [userMsg("hi")],
    tools: [echoTool],
    onAssistant: (m) => assistantUpdates.push(structuredClone(m)),
    onToolMessage: (m) => toolMessages.push(structuredClone(m)),
    persist: async (m) => {
      persisted.push(structuredClone(m));
    },
    signal: new AbortController().signal,
    now: () => 1000,
    newId: () => `id${++ids}`,
    ...overrides,
  };
  return { deps, assistantUpdates, toolMessages, persisted };
}

beforeEach(() => {
  echoTool.calls.length = 0;
});

test("streams text into one assistant message, records meta and persists final", async () => {
  const adapter = fakeAdapter([
    [
      { type: "text", delta: "Hel" },
      { type: "text", delta: "lo" },
      { type: "usage", tokensIn: 5, tokensOut: 2 },
      { type: "done", finishReason: "stop" },
    ],
  ]);
  const { deps, assistantUpdates, persisted } = makeDeps(adapter);
  const final = await runTurn(deps);

  expect(final.role).toBe("assistant");
  expect(final.parts).toEqual([{ type: "text", text: "Hello" }]);
  expect(final.meta).toMatchObject({ model: "m", provider: "Fake", tokensIn: 5, tokensOut: 2, finishReason: "stop" });
  expect(assistantUpdates.length).toBeGreaterThanOrEqual(2);
  expect(assistantUpdates.every((m) => m.id === final.id)).toBe(true);
  expect(persisted.at(-1)).toEqual(final);
  // request carries the system prompt built with tool guidance and the tools
  expect(adapter.requests[0].tools?.map((t) => t.name)).toEqual(["web_search"]);
  expect(adapter.requests[0].system).toContain("tool");
  expect(adapter.requests[0].messages.map((m) => m.role)).toEqual(["user"]);
});

test("reasoning deltas become a reasoning part before the text", async () => {
  const adapter = fakeAdapter([
    [
      { type: "reasoning", delta: "think" },
      { type: "text", delta: "answer" },
      { type: "done", finishReason: "stop" },
    ],
  ]);
  const { deps } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(final.parts).toEqual([
    { type: "reasoning", text: "think", durationMs: expect.any(Number) },
    { type: "text", text: "answer" },
  ]);
});

test("executes tool calls, appends a tool message, and re-requests with the extended history", async () => {
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "call_1", name: "web_search", argsDelta: '{"query":' },
      { type: "tool_call", index: 0, argsDelta: '"rust"}' },
      { type: "done", finishReason: "tool_calls" },
    ],
    [
      { type: "text", delta: "Rust is great" },
      { type: "done", finishReason: "stop" },
    ],
  ]);
  const { deps, toolMessages, persisted } = makeDeps(adapter);
  const final = await runTurn(deps);

  expect(echoTool.calls).toEqual([{ query: "rust" }]);
  expect(toolMessages).toHaveLength(1);
  expect(toolMessages[0].role).toBe("tool");
  expect(toolMessages[0].parts).toEqual([
    { type: "tool_result", toolCallId: "call_1", name: "web_search", content: "results for rust", isError: false },
  ]);
  expect(persisted.some((m) => m.id === toolMessages[0].id)).toBe(true);

  const second = adapter.requests[1];
  expect(second.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  expect(second.messages[1].parts[0]).toMatchObject({ type: "tool_call", id: "call_1", status: "done", result: "results for rust" });

  expect(final.parts).toEqual([
    { type: "tool_call", id: "call_1", name: "web_search", args: { query: "rust" }, status: "done", result: "results for rust" },
    { type: "text", text: "Rust is great" },
  ]);
});

test("caps the tool loop and reports it", async () => {
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "c", name: "web_search", argsDelta: '{"query":"x"}' },
      { type: "done", finishReason: "tool_calls" },
    ],
  ]);
  const { deps } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(adapter.requests).toHaveLength(MAX_TOOL_ROUNDS);
  expect(final.meta?.error).toMatch(/Tool loop limit/);
});

test("mid-stream throw keeps partial text and sets meta.error", async () => {
  const adapter = fakeAdapter([
    async function* () {
      yield { type: "text", delta: "par" } as StreamEvent;
      throw new Error("network down");
    },
  ]);
  const { deps, persisted } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(final.parts).toEqual([{ type: "text", text: "par" }]);
  expect(final.meta?.error).toBe("network down");
  expect(persisted.at(-1)).toEqual(final);
});

test("error events set meta.error with the provider message", async () => {
  const adapter = fakeAdapter([[{ type: "error", message: "Incorrect API key", status: 401 }]]);
  const { deps } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(final.meta?.error).toBe("Incorrect API key");
  expect(final.parts).toEqual([]);
});

test("invalid tool args produce an error tool result that is sent back to the model", async () => {
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "c1", name: "web_search", argsDelta: '{"query":' },
      { type: "done", finishReason: "tool_calls" },
    ],
    [{ type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }],
  ]);
  const { deps, toolMessages } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(echoTool.calls).toEqual([]);
  expect(toolMessages[0].parts[0]).toMatchObject({ type: "tool_result", isError: true, content: expect.stringContaining("invalid JSON") });
  expect(final.parts[0]).toMatchObject({ type: "tool_call", status: "error" });
});

test("unknown tool names produce an error result rather than a crash", async () => {
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "c1", name: "nope", argsDelta: "{}" },
      { type: "done", finishReason: "tool_calls" },
    ],
    [{ type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }],
  ]);
  const { deps, toolMessages } = makeDeps(adapter);
  await runTurn(deps);
  expect(toolMessages[0].parts[0]).toMatchObject({ type: "tool_result", isError: true, content: "Unknown tool: nope" });
});

test("omits tools and drops images for models flagged unsupported, with a notice", async () => {
  const adapter = fakeAdapter([[{ type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, {
    cfg: cfg([{ id: "m", vision: false, tools: false }]),
    messages: [userMsg("look", [{ type: "image", mime: "image/png", data: "AAA" }])],
  });
  const final = await runTurn(deps);
  expect(adapter.requests[0].tools).toBeUndefined();
  expect(adapter.requests[0].system).toBeUndefined();
  expect(adapter.requests[0].messages[0].parts).toEqual([{ type: "text", text: "look" }]);
  expect(final.meta?.notices?.[0]).toMatch(/image/i);
});

test("no tools enabled means no tools in the request and no tool guidance", async () => {
  const adapter = fakeAdapter([[{ type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, { tools: [] });
  await runTurn(deps);
  expect(adapter.requests[0].tools).toBeUndefined();
  expect(adapter.requests[0].system).toBeUndefined();
});

test("abort marks finishReason aborted and keeps partial output", async () => {
  const ac = new AbortController();
  const adapter = fakeAdapter([
    async function* () {
      yield { type: "text", delta: "so far" } as StreamEvent;
      ac.abort();
      yield { type: "text", delta: " more" } as StreamEvent;
      yield { type: "done", finishReason: "stop" } as StreamEvent;
    },
  ]);
  const { deps } = makeDeps(adapter, { signal: ac.signal });
  const final = await runTurn(deps);
  expect(final.parts).toEqual([{ type: "text", text: "so far" }]);
  expect(final.meta?.finishReason).toBe("aborted");
  expect(final.meta?.error).toBeUndefined();
});

test("generation settings flow into the request", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.temperature = 0.4;
  settings.generation.maxTokens = 123;
  const { deps } = makeDeps(adapter, { settings, cfg: cfg([{ id: "m", reasoning: true }]) });
  await runTurn(deps);
  expect(adapter.requests[0]).toMatchObject({ temperature: 0.4, maxTokens: 123, reasoning: true });
});

test("reasoning is only requested for models flagged as supporting it", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, { cfg: cfg([{ id: "m", reasoning: false }]) });
  await runTurn(deps);
  expect(adapter.requests[0].reasoning).toBeUndefined();

  const adapter2 = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps: deps2 } = makeDeps(adapter2, { cfg: cfg([{ id: "m", reasoning: true }]) });
  await runTurn(deps2);
  expect(adapter2.requests[0].reasoning).toBe(true);

  // unknown capability (hand-added model) → don't risk a 400
  const adapter3 = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps: deps3 } = makeDeps(adapter3, { cfg: cfg([{ id: "m" }]) });
  await runTurn(deps3);
  expect(adapter3.requests[0].reasoning).toBeUndefined();
});

test("turning Show reasoning off explicitly asks a thinking model not to think", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.streamReasoning = false;
  const { deps } = makeDeps(adapter, { settings, cfg: cfg([{ id: "m", reasoning: true }]) });
  await runTurn(deps);
  expect(adapter.requests[0].reasoning).toBe(false);
});

test("records first-token latency and tokens per second from usage", async () => {
  let t = 1000;
  const adapter = fakeAdapter([
    async function* () {
      t += 500; // time to first token
      yield { type: "text", delta: "Hello " } as StreamEvent;
      t += 1000; // generation time
      yield { type: "text", delta: "world" } as StreamEvent;
      yield { type: "usage", tokensIn: 5, tokensOut: 20 } as StreamEvent;
      yield { type: "done", finishReason: "stop" } as StreamEvent;
    },
  ]);
  const { deps } = makeDeps(adapter, { now: () => t });
  const final = await runTurn(deps);
  expect(final.meta?.firstTokenMs).toBe(500);
  expect(final.meta?.tokensPerSecond).toBeCloseTo(20, 1);
  expect(final.meta?.tokensEstimated).toBeUndefined();
});

test("prefers the provider's own generation time when usage carries it", async () => {
  let t = 1000;
  const adapter = fakeAdapter([
    async function* () {
      t += 100;
      yield { type: "text", delta: "x" } as StreamEvent;
      t += 4000; // wall clock says 4s, but the provider says generation took 2s
      yield { type: "usage", tokensOut: 40, evalMs: 2000 } as StreamEvent;
      yield { type: "done", finishReason: "stop" } as StreamEvent;
    },
  ]);
  const { deps } = makeDeps(adapter, { now: () => t });
  const final = await runTurn(deps);
  expect(final.meta?.tokensPerSecond).toBeCloseTo(20, 1);
});

test("estimates tokens from text when the provider reports no usage", async () => {
  let t = 1000;
  const adapter = fakeAdapter([
    async function* () {
      t += 200;
      yield { type: "text", delta: "a".repeat(400) } as StreamEvent;
      t += 2000;
      yield { type: "done", finishReason: "stop" } as StreamEvent;
    },
  ]);
  const { deps } = makeDeps(adapter, { now: () => t });
  const final = await runTurn(deps);
  expect(final.meta?.tokensOut).toBe(100);
  expect(final.meta?.tokensEstimated).toBe(true);
  expect(final.meta?.tokensPerSecond).toBeCloseTo(50, 1);
});

test("per-model and per-chat params reach the request with a pinned context window", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, {
    cfg: cfg([{ id: "m", contextLength: 131072, params: { topK: 30, keepAlive: "1h" } }]),
    conv: { ...conv, params: { seed: 9, responseFormat: { type: "json" } } },
  });
  await runTurn(deps);
  expect(adapter.requests[0]).toMatchObject({ topK: 30, keepAlive: "1h", seed: 9, responseFormat: { type: "json" }, numCtx: 8192 });
  expect("think" in adapter.requests[0]).toBe(false);
});

test("model-card presets apply under the user's settings", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.temperature = 0.2;
  const { deps } = makeDeps(adapter, { settings, conv: { ...conv, modelId: "gemma3:12b" }, cfg: cfg([{ id: "gemma3:12b" }]) });
  await runTurn(deps);
  expect(adapter.requests[0]).toMatchObject({ temperature: 0.2, topP: 0.95, topK: 64, minP: 0.01 });
});

test("DeepSeek R1 gets the system prompt folded into the first user turn", async () => {
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, {
    conv: { ...conv, modelId: "deepseek-r1:14b", systemPrompt: "Answer in French." },
    cfg: cfg([{ id: "deepseek-r1:14b", tools: false }]),
  });
  await runTurn(deps);
  const req = adapter.requests[0];
  expect(req.system).toBeUndefined();
  expect(req.messages[0].parts[0]).toEqual({ type: "text", text: "Answer in French." });
  expect(req.messages[0].parts[1]).toEqual({ type: "text", text: "hi" });
  // the caller's history is not mutated
  expect(deps.messages[0].parts).toHaveLength(1);
});

test("foldSystemIntoFirstUser leaves histories without a user turn alone", () => {
  const sys: Message = { id: "s", conversationId: "c", role: "system", createdAt: 1, parts: [{ type: "text", text: "x" }] };
  expect(foldSystemIntoFirstUser("p", [sys])).toEqual([sys]);
});
