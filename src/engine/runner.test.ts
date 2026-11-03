import { foldSystemIntoFirstUser, runTurn, MAX_TOOL_REPAIRS, MAX_TOOL_ROUNDS, THINK_OFF_IGNORED, reasoningBudgetNotice, type LiveState, type RunnerDeps } from "./runner";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import { buildOpenAIBody } from "./providers/openai";
import { FINALIZE_INSTRUCTION, finalizeNotice, historyShape, toolPairProblems, type ToolLoopDiagnostic } from "./toolLoop";
import { NO_READABLE_TEXT } from "./tools/fetchUrl";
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

const search = (id: string, query: string): StreamEvent[] => [
  { type: "tool_call", index: 0, id, name: "web_search", argsDelta: JSON.stringify({ query }) },
  { type: "done", finishReason: "tool_calls" },
];
const answer = (text: string): StreamEvent[] => [{ type: "text", delta: text }, { type: "done", finishReason: "stop" }];
/** Distinct searches for every tool round, then `last` for the finalization request. */
const budgetScripts = (last: Script): Script[] => [...Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => search(`s${i}`, `topic ${i}`)), last];

test("whitespace-only text between tool rounds is dropped from the reply", async () => {
  const adapter = fakeAdapter([
    [
      { type: "reasoning", delta: "search first" },
      { type: "text", delta: "\n\n" },
      { type: "tool_call", index: 0, id: "a", name: "web_search", argsDelta: '{"query":"x"}' },
      { type: "done", finishReason: "tool_calls" },
    ],
    [{ type: "text", delta: "Answer." }, { type: "done", finishReason: "stop" }],
  ]);
  const { deps } = makeDeps(adapter);
  const final = await runTurn(deps);
  expect(final.parts.map((p) => p.type)).toEqual(["reasoning", "tool_call", "text"]);
  expect(adapter.requests[1].messages[1].parts.map((p) => p.type)).toEqual(["reasoning", "tool_call"]);
});

describe("reasoning budget", () => {
  // 35 characters ≈ 10 tokens per delta (estimate: 3.5 characters a token)
  const chunk = "x".repeat(35);
  const long: StreamEvent[] = [
    { type: "reasoning", delta: chunk },
    { type: "reasoning", delta: chunk },
    { type: "reasoning", delta: chunk },
    { type: "reasoning", delta: chunk },
    { type: "text", delta: "ok" },
    { type: "done", finishReason: "stop" },
  ];
  const withBudget = (reasoningBudget: number) => ({ ...cfg([{ id: "m", params: { reasoningBudget } }]), flavor: "llamacpp" as const });

  test("thinking past the model's budget ends it once, and the reply says why", async () => {
    let calls = 0;
    const { deps } = makeDeps(fakeAdapter([long]), { cfg: withBudget(20), onReasoningBudget: () => calls++ });
    const final = await runTurn(deps);
    expect(calls).toBe(1);
    expect(final.meta?.notices).toEqual([reasoningBudgetNotice(20)]);
  });

  test("a budget on a provider that cannot end reasoning is ignored", async () => {
    let calls = 0;
    const final = await runTurn(
      makeDeps(fakeAdapter([long]), {
        cfg: cfg([{ id: "m", params: { reasoningBudget: 20 } }]),
        onReasoningBudget: () => calls++,
      }).deps,
    );
    expect(calls).toBe(0);
    expect(final.meta?.notices).toBeUndefined();
  });

  test("thinking within the budget, no (or a negative) budget, or Gemini (enforced by the API) is left alone", async () => {
    let calls = 0;
    const onReasoningBudget = () => calls++;
    for (const c of [withBudget(1000), withBudget(-1), cfg(), { ...withBudget(20), kind: "gemini" as const }]) {
      const final = await runTurn(makeDeps(fakeAdapter([long]), { cfg: c, onReasoningBudget }).deps);
      expect(final.meta?.notices).toBeUndefined();
    }
    expect(calls).toBe(0);
  });
});

describe("Think set to Off", () => {
  const offConv = { ...conv, params: { think: false } };
  const thinking: StreamEvent[] = [{ type: "reasoning", delta: "hmm" }, { type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }];

  test("a model that thinks anyway gets a notice on the reply and is reported", async () => {
    const seen: boolean[] = [];
    const adapter = fakeAdapter([thinking]);
    const { deps } = makeDeps(adapter, { conv: offConv, onThinkOff: (ignored) => seen.push(ignored) });
    const final = await runTurn(deps);
    expect(adapter.requests[0].reasoning).toBe(false);
    expect(final.meta?.notices).toContain(THINK_OFF_IGNORED);
    expect(seen).toEqual([true]);
  });

  test("a model that follows it gets no notice and is reported as following", async () => {
    const seen: boolean[] = [];
    const { deps } = makeDeps(fakeAdapter([answer("ok")]), { conv: offConv, onThinkOff: (ignored) => seen.push(ignored) });
    const final = await runTurn(deps);
    expect(final.meta?.notices).toBeUndefined();
    expect(seen).toEqual([false]);
  });

  test("nothing is checked when Think isn't Off (thinking on, or the default)", async () => {
    const seen: boolean[] = [];
    for (const c of [{ ...conv, params: { think: true } }, conv]) {
      const { deps } = makeDeps(fakeAdapter([thinking]), { conv: c, onThinkOff: (ignored) => seen.push(ignored) });
      const final = await runTurn(deps);
      expect(final.meta?.notices).toBeUndefined();
    }
    expect(seen).toEqual([]);
  });
});

describe("think: an effort the chat template rejects", () => {
  const JINJA_REJECTION =
    "While executing CallExpression at line 49, column 28 in source: ... Error: Jinja Exception: Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.";
  const highConv = { ...conv, params: { think: "high" } };
  const thinker = cfg([{ id: "m", reasoning: true }]);

  test("learns the template's levels and resends once with thinking on", async () => {
    const learned: string[][] = [];
    const adapter = fakeAdapter([[{ type: "error", message: JINJA_REJECTION }], answer("ok")]);
    const { deps } = makeDeps(adapter, { cfg: thinker, conv: highConv, onThinkLevels: (l) => learned.push(l) });
    const final = await runTurn(deps);
    expect(adapter.requests.map((r) => r.reasoning)).toEqual(["high", true]);
    expect(learned).toEqual([["low", "medium", "xhigh"]]);
    expect(final.meta?.error).toBeUndefined();
    expect(final.parts).toEqual([{ type: "text", text: "ok" }]);
  });

  test("a thrown rejection is handled the same way; any other error is shown as it is", async () => {
    const throwing = (message: string) => async function* (): AsyncIterable<StreamEvent> {
      throw new Error(message);
    };
    const adapter = fakeAdapter([throwing(JINJA_REJECTION), answer("ok")]);
    const { deps } = makeDeps(adapter, { cfg: thinker, conv: highConv });
    expect((await runTurn(deps)).meta?.error).toBeUndefined();
    expect(adapter.requests).toHaveLength(2);

    const other = fakeAdapter([[{ type: "error", message: "HTTP 500: out of memory" }], answer("ok")]);
    const { deps: d2 } = makeDeps(other, { cfg: thinker, conv: highConv });
    expect((await runTurn(d2)).meta?.error).toContain("out of memory");
    expect(other.requests).toHaveLength(1);
  });
});

describe("tool loop: history, repeats and finalization", () => {
  test("each round's history declares every call once, answered right after it", async () => {
    const adapter = fakeAdapter([search("a", "alpha"), search("b", "beta"), search("c", "gamma"), answer("done")]);
    const { deps } = makeDeps(adapter);
    await runTurn(deps);
    const last = adapter.requests[3];
    expect(toolPairProblems(last.messages)).toEqual([]);
    expect(historyShape(last.messages)).toBe("user, assistant[call a], tool[a], assistant[call b], tool[b], assistant[call c], tool[c]");
    // In the OpenAI body every call appears exactly once.
    const body = JSON.stringify(buildOpenAIBody(last, "llamaswap"));
    for (const id of ["a", "b", "c"]) expect(body.split(`"id":"${id}"`)).toHaveLength(2);
  });

  test("a call id the server reuses in a later round gets a fresh one", async () => {
    const adapter = fakeAdapter([search("call_0", "alpha"), search("call_0", "beta"), answer("done")]);
    const { deps, toolMessages } = makeDeps(adapter);
    await runTurn(deps);
    const ids = toolMessages.map((m) => (m.parts[0] as { toolCallId: string }).toolCallId);
    expect(ids[0]).toBe("call_0");
    expect(ids[1]).not.toBe("call_0");
    expect(toolPairProblems(adapter.requests[2].messages)).toEqual([]);
  });

  test("parallel calls each get one matching result; identical ones run once", async () => {
    const adapter = fakeAdapter([
      [
        { type: "tool_call", index: 0, id: "p1", name: "web_search", argsDelta: '{"query":"a"}' },
        { type: "tool_call", index: 1, id: "p2", name: "web_search", argsDelta: '{"query":"b"}' },
        { type: "tool_call", index: 2, id: "p3", name: "web_search", argsDelta: '{"query":"a"}' },
        { type: "done", finishReason: "tool_calls" },
      ],
      answer("done"),
    ]);
    const { deps, toolMessages } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(echoTool.calls).toEqual([{ query: "a" }, { query: "b" }]);
    expect(toolMessages[0].parts.map((p) => (p as { toolCallId: string }).toolCallId)).toEqual(["p1", "p2", "p3"]);
    expect(toolMessages[0].parts[2]).toMatchObject({ content: expect.stringContaining("results for a") });
    expect(final.parts.filter((p) => p.type === "tool_call").map((p) => p.status)).toEqual(["done", "done", "skipped"]);
  });

  test("the same search again isn't run: the earlier result comes back with a warning, then the turn is finished", async () => {
    const adapter = fakeAdapter([search("a", "x"), search("b", "x"), search("c", "x"), answer("From what I found: x.")]);
    const { deps, toolMessages } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(echoTool.calls).toEqual([{ query: "x" }]);
    expect(toolMessages[1].parts[0]).toMatchObject({ content: expect.stringMatching(/^You already made this exact web_search call[\s\S]*results for x$/) });
    expect(adapter.requests).toHaveLength(4);
    expect(adapter.requests[3].toolChoice).toBe("none");
    expect(final.meta?.error).toBeUndefined();
    expect(final.meta?.notices).toContain(finalizeNotice("repetition"));
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "From what I found: x." });
  });

  test("the incident's alternating searches are bounded and end in a finalization attempt", async () => {
    const queries = [
      "Python weather API next 3 days Waihi New Zealand free no key",
      "Waihi New Zealand latitude longitude",
      "Open-Meteo API forecast_days parameter 3 days",
      "Open-Meteo forecast_days parameter",
      "Open-Meteo API documentation forecast days",
    ];
    const adapter = fakeAdapter([...queries.map((q, i) => search(`q${i}`, q)), answer("import requests ...")]);
    const { deps } = makeDeps(adapter);
    const final = await runTurn(deps);
    // Rounds 4 and 5 add nothing to round 3: warned once, then finished with tools disabled.
    expect(echoTool.calls).toHaveLength(3);
    expect(adapter.requests).toHaveLength(6);
    expect(adapter.requests[5].toolChoice).toBe("none");
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "import requests ..." });
  });

  test("distinct lookups keep running for the whole budget, then one tools-disabled request answers", async () => {
    const adapter = fakeAdapter(budgetScripts(answer("Summary of all topics.")));
    const { deps, toolMessages } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(echoTool.calls).toHaveLength(MAX_TOOL_ROUNDS);
    expect(adapter.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    const last = adapter.requests.at(-1)!;
    expect(last.toolChoice).toBe("none");
    expect(last.tools?.map((t) => t.name)).toEqual(["web_search"]);
    expect(last.messages.at(-1)).toMatchObject({ role: "user", parts: [{ type: "text", text: FINALIZE_INSTRUCTION }] });
    // Everything collected is still in the request, in a valid shape.
    expect(last.messages.filter((m) => m.role === "tool")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(toolPairProblems(last.messages)).toEqual([]);
    expect(adapter.requests.slice(0, -1).every((r) => r.toolChoice === undefined)).toBe(true);
    expect(toolMessages).toHaveLength(MAX_TOOL_ROUNDS);
    expect(final.meta).toMatchObject({ finishReason: "stop", notices: [finalizeNotice("budget")] });
    expect(final.meta?.error).toBeUndefined();
  });

  test("tool calls during finalization never run, and the turn reports an honest partial status", async () => {
    const adapter = fakeAdapter(budgetScripts(search("late", "one more")));
    const { deps, toolMessages } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(adapter.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(echoTool.calls).toHaveLength(MAX_TOOL_ROUNDS);
    expect(final.parts.some((p) => p.type === "tool_call" && p.id === "late")).toBe(false);
    expect(final.meta?.finishReason).toBe("tool_loop_limit");
    expect(final.meta?.error).toMatch(/Tool loop limit reached \(8 rounds\) and the model didn't write an answer/);
    // The completed lookups stay in the reply and the chat.
    expect(final.parts.filter((p) => p.type === "tool_call")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(toolMessages).toHaveLength(MAX_TOOL_ROUNDS);
  });

  test("a failed finalization request keeps the collected work and says what happened", async () => {
    const adapter = fakeAdapter(budgetScripts([{ type: "error", message: "server busy", status: 503 }]));
    const { deps, persisted } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(final.meta?.error).toBe("Couldn't write a final answer after the tool rounds: server busy");
    expect(final.parts.filter((p) => p.type === "tool_call")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(persisted.filter((m) => m.role === "tool")).toHaveLength(MAX_TOOL_ROUNDS);
  });

  test("cancelling during finalization ends the turn as aborted", async () => {
    const ac = new AbortController();
    const adapter = fakeAdapter(
      budgetScripts(async function* () {
        ac.abort();
        yield { type: "text", delta: "late" } as StreamEvent;
      }),
    );
    const { deps } = makeDeps(adapter, { signal: ac.signal });
    const final = await runTurn(deps);
    expect(final.meta?.finishReason).toBe("aborted");
    expect(adapter.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
  });

  test("an error result is shown to the model, retried once, then not again", async () => {
    let runs = 0;
    const flaky: Tool = {
      definition: echoTool.definition,
      async run() {
        runs++;
        return "Error: search provider timed out";
      },
    };
    const adapter = fakeAdapter([search("a", "x"), search("b", "x"), search("c", "x"), answer("Search is unavailable.")]);
    const { deps, toolMessages } = makeDeps(adapter, { tools: [flaky] });
    const final = await runTurn(deps);
    expect(runs).toBe(2);
    expect(toolMessages[0].parts[0]).toMatchObject({ isError: true, content: "Error: search provider timed out" });
    expect(toolMessages[2].parts[0]).toMatchObject({ isError: true, content: expect.stringContaining("not run again") });
    // Three rounds in a row that learned nothing: finished with tools disabled.
    expect(adapter.requests).toHaveLength(4);
    expect(adapter.requests.at(-1)!.toolChoice).toBe("none");
    expect(final.meta?.notices).toContain(finalizeNotice("stalled"));
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "Search is unavailable." });
  });

  test("searches that keep finding nothing end the loop after three rounds (the 2.0.4 Mellum run)", async () => {
    const empty: Tool = {
      definition: echoTool.definition,
      async run(args) {
        return `No results found for "${String(args.query)}".`;
      },
    };
    const adapter = fakeAdapter([
      search("a", "Waihi New Zealand coordinates latitude longitude"),
      search("b", "Waihi New Zealand latitude longitude"),
      search("c", "Waihi New Zealand coordinates"),
      answer("Here is the script, using Waihi's approximate coordinates."),
    ]);
    const { deps } = makeDeps(adapter, { tools: [empty] });
    const final = await runTurn(deps);
    expect(adapter.requests).toHaveLength(4);
    expect(adapter.requests[3].toolChoice).toBe("none");
    expect(final.meta?.notices).toContain(finalizeNotice("stalled"));
  });

  test("a rate-limited search stops further searches in the reply", async () => {
    let runs = 0;
    const blocked: Tool = {
      definition: echoTool.definition,
      async run() {
        runs++;
        throw new Error("search unavailable: DuckDuckGo is limiting searches from this computer right now");
      },
    };
    const adapter = fakeAdapter([search("a", "alpha"), search("b", "beta"), search("c", "gamma"), answer("I couldn't search, but…")]);
    const { deps, toolMessages, assistantUpdates } = makeDeps(adapter, { tools: [blocked] });
    const final = await runTurn(deps);
    expect(runs).toBe(1);
    expect(toolMessages[0].parts[0]).toMatchObject({ isError: true, content: expect.stringMatching(/^Error: search unavailable/) });
    expect(toolMessages[1].parts[0]).toMatchObject({ isError: true, content: expect.stringMatching(/^Not run: web_search is unavailable/) });
    expect(assistantUpdates.at(-1)!.parts.filter((p) => p.type === "tool_call").map((p) => p.status)).toEqual(["error", "skipped", "skipped"]);
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "I couldn't search, but…" });
  });

  test("local servers: the final request is plain chat with the collected results in the user's message", async () => {
    const adapter = fakeAdapter([search("a", "alpha"), search("b", "alpha"), search("c", "beta"), ...budgetScripts(answer("The script.")).slice(3)]);
    const { deps, toolMessages } = makeDeps(adapter, { cfg: { ...cfg(), flavor: "llamaswap" } });
    const final = await runTurn(deps);
    const last = adapter.requests.at(-1)!;
    // No tools, no tool messages, no tool guidance; thinking off where the template honours it.
    expect(last.tools).toBeUndefined();
    expect(last.toolChoice).toBeUndefined();
    expect(last.system).toBeUndefined();
    expect(last.reasoning).toBe(false);
    expect(last.messages.map((m) => m.role)).toEqual(["user"]);
    const text = last.messages[0].parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(text).toMatch(/^hi\n/);
    expect(text).toContain('[Web search: "alpha"]\nresults for alpha');
    expect(text).toContain('[Web search: "beta"]\nresults for beta');
    expect(text.match(/results for alpha/g)).toHaveLength(1); // the skipped repeat is left out
    expect(text.endsWith(FINALIZE_INSTRUCTION)).toBe(true);
    // Earlier rounds are unchanged, and the chat keeps every call and result.
    expect(adapter.requests.slice(0, -1).every((r) => r.tools?.length === 1 && r.reasoning !== false)).toBe(true);
    expect(toolMessages).toHaveLength(MAX_TOOL_ROUNDS);
    expect(final.parts.filter((p) => p.type === "tool_call")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "The script." });
  });

  test("a page without readable text counts as finding nothing", async () => {
    const blank: Tool = {
      definition: { name: "fetch_url", description: "f", parameters: { type: "object", properties: { url: { type: "string" } } } },
      async run(args) {
        return `URL: ${String(args.url)}\n\n${NO_READABLE_TEXT} this page probably needs JavaScript to show its content. Try a different source.`;
      },
    };
    const read = (id: string, url: string): StreamEvent[] => [
      { type: "tool_call", index: 0, id, name: "fetch_url", argsDelta: JSON.stringify({ url }) },
      { type: "done", finishReason: "tool_calls" },
    ];
    const adapter = fakeAdapter([read("a", "https://a"), read("b", "https://b"), read("c", "https://c"), answer("ok")]);
    const { deps } = makeDeps(adapter, { tools: [blank] });
    const final = await runTurn(deps);
    expect(adapter.requests).toHaveLength(4);
    expect(final.meta?.notices).toContain(finalizeNotice("stalled"));
  });

  test("a final reply that is only a tool call written as text is not shown as the answer", async () => {
    const adapter = fakeAdapter(
      budgetScripts(answer('<tool_call>\n{"name": "fetch_url", "arguments": {"url": "https://www.metservice.com/"}}\n</tool_call>')),
    );
    const events: ToolLoopDiagnostic[] = [];
    const { deps } = makeDeps(adapter, { onDiagnostic: (d) => events.push(d) });
    const final = await runTurn(deps);
    expect(final.meta?.finishReason).toBe("tool_loop_limit");
    expect(final.meta?.error).toMatch(/didn't write an answer/);
    expect(final.parts.some((p) => p.type === "text")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ event: "finalize_result", outcome: "no_answer", ignoredCalls: 1 }));
  });

  test("a new turn starts with a fresh repeat history", async () => {
    const first = makeDeps(fakeAdapter([search("a", "x"), answer("ok")]));
    await runTurn(first.deps);
    const second = makeDeps(fakeAdapter([search("b", "x"), answer("ok")]));
    await runTurn(second.deps);
    expect(echoTool.calls).toEqual([{ query: "x" }, { query: "x" }]);
  });

  test("diagnostics carry shapes, decisions and sizes but no tool results", async () => {
    const events: ToolLoopDiagnostic[] = [];
    const adapter = fakeAdapter([search("a", "x"), search("b", "x"), search("c", "x"), answer("ok")]);
    const { deps } = makeDeps(adapter, { onDiagnostic: (d) => events.push(d) });
    await runTurn(deps);
    expect(events.filter((e) => e.event === "tool").map((e) => [e.callId, e.decision, e.status])).toEqual([
      ["a", "run", "ok"],
      ["b", "repeat", "skipped"],
      ["c", "repeat", "skipped"],
    ]);
    expect(events).toContainEqual(expect.objectContaining({ event: "finalize", reason: "repetition", round: 4 }));
    expect(events).toContainEqual(expect.objectContaining({ event: "finalize_result", outcome: "answer" }));
    expect(events.filter((e) => e.event === "request").every((e) => !e.problems)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("results for x");
  });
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
  expect(toolMessages[0].parts[0]).toMatchObject({ type: "tool_result", isError: true, content: expect.stringContaining("not valid JSON") });
  expect(toolMessages[0].parts[0]).toMatchObject({ content: expect.stringContaining('"query":{"type":"string"}') });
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
  expect(toolMessages[0].parts[0]).toMatchObject({ type: "tool_result", isError: true, content: 'Error: unknown tool "nope". Available tools: web_search. Call one of these by its exact name.' });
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

test("DeepSeek R1 still folds the system prompt when sampler presets are disabled", async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.usePresets = false;
  const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, {
    settings,
    conv: { ...conv, modelId: "deepseek-r1:14b", systemPrompt: "Answer in French." },
    cfg: cfg([{ id: "deepseek-r1:14b", tools: false }]),
  });
  await runTurn(deps);
  expect(adapter.requests[0].system).toBeUndefined();
  expect(adapter.requests[0].messages[0].parts[0]).toEqual({ type: "text", text: "Answer in French." });
});

test("foldSystemIntoFirstUser leaves histories without a user turn alone", () => {
  const sys: Message = { id: "s", conversationId: "c", role: "system", createdAt: 1, parts: [{ type: "text", text: "x" }] };
  expect(foldSystemIntoFirstUser("p", [sys])).toEqual([sys]);
});

// ---- context window / overflow policies -------------------------------------------

describe("context overflow", () => {
  // contextLength 1000 → budget 750 (25% reserved). Each 700-char message ≈ 204 tokens.
  const smallCtx = () => cfg([{ id: "m", contextLength: 1000 }]);
  const long = (c: string) => c.repeat(700);
  const turn = (i: number): Message[] => [
    { id: `u${i}`, conversationId: "c", role: "user", createdAt: i * 10, parts: [{ type: "text", text: long(String(i)) }] },
    { id: `a${i}`, conversationId: "c", role: "assistant", createdAt: i * 10 + 1, parts: [{ type: "text", text: long("r") }] },
  ];
  const latest: Message = { id: "now", conversationId: "c", role: "user", createdAt: 999, parts: [{ type: "text", text: "and now?" }] };
  const history = [...turn(0), ...turn(1), ...turn(2), latest];
  const ok: StreamEvent[] = [
    { type: "text", delta: "ok" },
    { type: "done", finishReason: "stop" },
  ];

  test("truncate: drops the oldest turns, keeps the latest, notes it on the reply", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, { cfg: smallCtx(), tools: [], messages: history });
    const final = await runTurn(deps);
    expect(adapter.requests[0].messages.map((m) => m.id)).toEqual(["u2", "a2", "now"]);
    expect(final.meta?.contextDropped).toBe(4);
    expect(final.meta?.notices).toEqual(["4 earlier messages were left out to fit the context window."]);
    expect(final.meta?.promptEstimate).toBeGreaterThan(400);
  });

  test("pinned messages survive truncation", async () => {
    const adapter = fakeAdapter([ok]);
    const pinned = history.map((m) => (m.id === "u0" ? { ...m, meta: { pinned: true } } : m));
    const { deps } = makeDeps(adapter, { cfg: smallCtx(), tools: [], messages: pinned });
    await runTurn(deps);
    const ids = adapter.requests[0].messages.map((m) => m.id);
    expect(ids[0]).toBe("u0");
    expect(ids).toContain("now");
    expect(ids).not.toContain("a0");
  });

  test("hosted models without a known window are never trimmed", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, { tools: [], messages: history });
    const final = await runTurn(deps);
    expect(adapter.requests[0].messages).toHaveLength(history.length);
    expect(final.meta?.contextDropped).toBeUndefined();
  });

  test("stop: refuses to send and explains the options", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps, persisted } = makeDeps(adapter, {
      cfg: smallCtx(),
      tools: [],
      messages: history,
      conv: { ...conv, params: { overflow: "stop" } },
    });
    const final = await runTurn(deps);
    expect(adapter.requests).toHaveLength(0);
    expect(final.meta?.finishReason).toBe("context_overflow");
    expect(final.meta?.error).toMatch(/no longer fits.*Chat settings/);
    expect(persisted.at(-1)?.id).toBe(final.id);
  });

  test("summarize: one summary after the system prompt, stored, and reused on the next turn", async () => {
    const settings = { ...DEFAULT_SETTINGS, customInstructions: "Be terse.", generation: { ...DEFAULT_SETTINGS.generation, overflow: "summarize" as const } };
    const summarize = vi.fn().mockResolvedValue("They discussed 0 and 1.");
    const onSummary = vi.fn();
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, { cfg: smallCtx(), tools: [], messages: history, settings, summarize, onSummary });
    const final = await runTurn(deps);

    expect(summarize).toHaveBeenCalledTimes(1);
    const [msgs, previous, , maxTokens] = summarize.mock.calls[0];
    expect((msgs as Message[]).map((m) => m.id)).toEqual(["u0", "a0", "u1", "a1"]);
    expect(previous).toBeUndefined();
    expect(maxTokens).toBe(75);
    const req = adapter.requests[0];
    expect(req.system).toMatch(/^Be terse\.\n\nSummary of the earlier part[\s\S]*They discussed 0 and 1\./);
    expect(req.messages.map((m) => m.id)).toEqual(["u2", "a2", "now"]);
    expect(onSummary).toHaveBeenCalledWith({ text: "They discussed 0 and 1.", throughId: "a1", createdAt: 1000 });
    expect(final.meta?.notices).toEqual(["4 earlier messages were summarized to fit the context window."]);

    // Next turn: same dropped set → the stored summary is reused byte-for-byte, no model call.
    const summary = onSummary.mock.calls[0][0];
    const next = [...history, final, { ...latest, id: "now2" }];
    const adapter2 = fakeAdapter([ok]);
    const run2 = makeDeps(adapter2, {
      cfg: smallCtx(),
      tools: [],
      messages: next,
      settings,
      summarize,
      onSummary,
      conv: { ...conv, params: { contextSummary: summary } },
    });
    await runTurn(run2.deps);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(adapter2.requests[0].system).toBe(req.system);
  });

  test("summarize failure falls back to truncation with a notice", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, {
      cfg: smallCtx(),
      tools: [],
      messages: history,
      conv: { ...conv, params: { overflow: "summarize" } },
      summarize: vi.fn().mockRejectedValue(new Error("model busy")),
    });
    const final = await runTurn(deps);
    expect(adapter.requests[0].system).toBeUndefined();
    expect(final.meta?.notices).toEqual([
      "4 earlier messages were left out to fit the context window.",
      "Couldn't summarize the earlier messages (model busy); they were left out instead.",
    ]);
  });

  test("uses exact counts when the caller provides them", async () => {
    const adapter = fakeAdapter([ok]);
    const countTokens = vi.fn().mockResolvedValue(() => 10);
    const { deps } = makeDeps(adapter, { cfg: smallCtx(), tools: [], messages: history, countTokens });
    const final = await runTurn(deps);
    expect(countTokens).toHaveBeenCalledWith(history);
    expect(adapter.requests[0].messages).toHaveLength(history.length);
    expect(final.meta?.contextDropped).toBeUndefined();
  });
});

test("tool definitions are sent sorted by name", async () => {
  const mk = (name: string): Tool => ({ definition: { name, description: name, parameters: { type: "object" } }, run: async () => "" });
  const adapter = fakeAdapter([[{ type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
  const { deps } = makeDeps(adapter, { tools: [mk("web_search"), mk("calculator"), mk("fetch_url")] });
  await runTurn(deps);
  expect(adapter.requests[0].tools?.map((t) => t.name)).toEqual(["calculator", "fetch_url", "web_search"]);
});

describe("Phase 3: stats, live state, orphan reasoning", () => {
  test("server-reported prompt stats land on the reply; provider tok/s wins", async () => {
    const adapter = fakeAdapter([
      [
        { type: "text", delta: "x" },
        { type: "usage", tokensIn: 1200, tokensOut: 40, evalMs: 2000, tokensPerSecond: 33.33, promptMs: 300, promptTokensPerSecond: 3333.3, cachedTokens: 200, loadMs: 4100 },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(final.meta).toMatchObject({ tokensIn: 1200, tokensOut: 40, tokensPerSecond: 33.3, promptMs: 300, promptTokensPerSecond: 3333.3, cachedTokens: 200, loadMs: 4100 });
  });

  test("progress and completion id are reported live and progress clears on the first token", async () => {
    const lives: LiveState[] = [];
    const adapter = fakeAdapter([
      [
        { type: "response_id", id: "cmpl-1" },
        { type: "progress", processed: 100, total: 400, cached: 50 },
        { type: "progress", processed: 400, total: 400, cached: 50 },
        { type: "reasoning", delta: "hm" },
        { type: "progress", processed: 400, total: 400 }, // late: ignored
        { type: "text", delta: "ok" },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps, persisted } = makeDeps(adapter, { onLive: (l) => lives.push(structuredClone(l)) });
    await runTurn(deps);
    expect(lives).toEqual([
      { completionId: "cmpl-1" },
      { completionId: "cmpl-1", progress: { processed: 100, total: 400, cached: 50 } },
      { completionId: "cmpl-1", progress: { processed: 400, total: 400, cached: 50 } },
      { completionId: "cmpl-1", progress: undefined },
    ]);
    // never persisted
    expect(JSON.stringify(persisted)).not.toMatch(/progress|cmpl-1/);
  });

  test("retro_reasoning turns the text streamed so far into a reasoning part", async () => {
    let t = 1000;
    const adapter = fakeAdapter([
      async function* () {
        t += 100;
        yield { type: "text", delta: "let me think" } as StreamEvent;
        t += 900;
        yield { type: "retro_reasoning" } as StreamEvent;
        yield { type: "reasoning", delta: " more" } as StreamEvent;
        yield { type: "text", delta: "Answer" } as StreamEvent;
        yield { type: "done", finishReason: "stop" } as StreamEvent;
      },
    ]);
    const { deps } = makeDeps(adapter, { now: () => t });
    const final = await runTurn(deps);
    expect(final.parts).toEqual([
      { type: "reasoning", text: "let me think more", durationMs: 900 },
      { type: "text", text: "Answer" },
    ]);
  });

  test("retro_reasoning after native reasoning folds the text into it", async () => {
    const adapter = fakeAdapter([
      [
        { type: "reasoning", delta: "a" },
        { type: "text", delta: "b" },
        { type: "retro_reasoning" },
        { type: "text", delta: "c" },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps } = makeDeps(adapter);
    const final = await runTurn(deps);
    expect(final.parts.map((p) => [p.type, (p as { text: string }).text])).toEqual([
      ["reasoning", "ab"],
      ["text", "c"],
    ]);
  });
});

describe("Phase 4: tree links, prefill, continue", () => {
  const twoRounds = () =>
    fakeAdapter([
      [
        { type: "tool_call", index: 0, id: "call_1", name: "web_search", argsDelta: '{"query":"a"}' },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "tool_call", index: 0, id: "call_2", name: "web_search", argsDelta: '{"query":"b"}' },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "text", delta: "done" },
        { type: "done", finishReason: "stop" },
      ],
    ]);

  test("the reply hangs under the last history message and tool messages chain below it", async () => {
    const { deps, toolMessages } = makeDeps(twoRounds());
    const final = await runTurn(deps);
    expect(final.parentId).toBe("u1");
    expect(toolMessages.map((m) => m.parentId)).toEqual([final.id, toolMessages[0].id]);
  });

  test("a new reply on an empty history has no parent", async () => {
    const { deps } = makeDeps(fakeAdapter([[{ type: "done", finishReason: "stop" }]]), { messages: [] });
    expect((await runTurn(deps)).parentId).toBeUndefined();
  });

  test("prefill: the reply starts with it, it is sent as req.prefill (first round only) and thinking is turned off", async () => {
    const adapter = fakeAdapter([
      [
        { type: "text", delta: " violets are blue" },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps, assistantUpdates } = makeDeps(adapter, { prefill: "Roses are red, ", cfg: cfg([{ id: "m", reasoning: true }]) });
    const final = await runTurn(deps);
    expect(assistantUpdates[0].parts).toEqual([{ type: "text", text: "Roses are red," }]);
    expect(adapter.requests[0].prefill).toBe("Roses are red,");
    expect(adapter.requests[0].reasoning).toBe(false);
    expect(final.parts).toEqual([{ type: "text", text: "Roses are red, violets are blue" }]);
  });

  test("prefill is not resent in later tool rounds (the history carries it)", async () => {
    const adapter = fakeAdapter([
      [
        { type: "tool_call", index: 0, id: "call_1", name: "web_search", argsDelta: '{"query":"a"}' },
        { type: "done", finishReason: "tool_calls" },
      ],
      [{ type: "text", delta: "!" }, { type: "done", finishReason: "stop" }],
    ]);
    const { deps } = makeDeps(adapter, { prefill: "Sure" });
    await runTurn(deps);
    expect(adapter.requests[0].prefill).toBe("Sure");
    expect(adapter.requests[1].prefill).toBeUndefined();
    expect(adapter.requests[1].messages[1].parts[0]).toEqual({ type: "text", text: "Sure" });
  });

  test("whitespace-only prefill is ignored; no prefill leaves reasoning alone", async () => {
    const adapter = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
    const { deps } = makeDeps(adapter, { prefill: "   ", cfg: cfg([{ id: "m", reasoning: true }]) });
    const final = await runTurn(deps);
    expect(adapter.requests[0].prefill).toBeUndefined();
    expect(adapter.requests[0].reasoning).toBe(true);
    expect(final.parts).toEqual([]);
  });

  test("continue appends to the same message with its visible text as prefill and merges stats", async () => {
    const partial: Message = {
      id: "a1",
      conversationId: "c",
      role: "assistant",
      parentId: "u1",
      createdAt: 20,
      parts: [
        { type: "reasoning", text: "hmm" },
        { type: "text", text: "Once upon a time \n" },
      ],
      meta: { model: "m", provider: "Fake", tokensOut: 10, durationMs: 2000, finishReason: "length", error: "x", tokensPerSecond: 5, pinned: true },
    };
    const adapter = fakeAdapter([
      [
        { type: "text", delta: " there was" },
        { type: "usage", tokensIn: 50, tokensOut: 4 },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps, persisted } = makeDeps(adapter, { continueFrom: partial, cfg: cfg([{ id: "m", reasoning: true }]) });
    const final = await runTurn(deps);

    expect(final.id).toBe("a1");
    expect(final.parentId).toBe("u1");
    expect(final.createdAt).toBe(20);
    expect(adapter.requests[0].prefill).toBe("Once upon a time");
    expect(adapter.requests[0].reasoning).toBe(false);
    expect(adapter.requests[0].messages.map((m) => m.id)).toEqual(["u1"]);
    expect(final.parts).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "Once upon a time there was" },
    ]);
    expect(final.meta).toMatchObject({ tokensOut: 14, tokensIn: 50, finishReason: "stop", pinned: true });
    expect(final.meta?.error).toBeUndefined();
    expect(final.meta?.durationMs).toBe(2000); // fake clock: 0 ms for this part
    expect(persisted.at(-1)?.id).toBe("a1");
    // the caller's message is not mutated
    expect(partial.parts[1]).toEqual({ type: "text", text: "Once upon a time \n" });
  });

  test("llama.cpp: a prefill or noThink always turns thinking off, even when the model isn't known to think", async () => {
    const llama = { ...cfg([{ id: "m" }]), flavor: "llamacpp" as const };
    const adapter = fakeAdapter([[{ type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(adapter, { prefill: "Sure", cfg: llama }).deps);
    expect(adapter.requests[0].reasoning).toBe(false);
    const partial: Message = { id: "a1", conversationId: "c", role: "assistant", parentId: "u1", createdAt: 20, parts: [{ type: "reasoning", text: "hm" }] };
    const adapter2 = fakeAdapter([[{ type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(adapter2, { continueFrom: partial, noThink: true, cfg: llama }).deps);
    expect(adapter2.requests[0].reasoning).toBe(false);
    // Without a prefill nothing is forced.
    const adapter3 = fakeAdapter([[{ type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(adapter3, { cfg: llama }).deps);
    expect(adapter3.requests[0].reasoning).toBeUndefined();
  });

  test("continue without visible text (Answer-now fallback) sends no prefill and can ask the model not to think", async () => {
    const partial: Message = { id: "a1", conversationId: "c", role: "assistant", parentId: "u1", createdAt: 20, parts: [{ type: "reasoning", text: "thinking…" }] };
    const adapter = fakeAdapter([[{ type: "text", delta: "Answer" }, { type: "done", finishReason: "stop" }]]);
    const { deps } = makeDeps(adapter, { continueFrom: partial, noThink: true, cfg: cfg([{ id: "m", reasoning: true }]) });
    const final = await runTurn(deps);
    expect(adapter.requests[0].prefill).toBeUndefined();
    expect(adapter.requests[0].reasoning).toBe(false);
    expect(final.parts).toEqual([
      { type: "reasoning", text: "thinking…" },
      { type: "text", text: "Answer" },
    ]);
    expect(final.meta).toMatchObject({ tokensOut: 2, tokensEstimated: true });
  });
});

// ---- token confidence (logprobs) -------------------------------------------------------

describe("token confidence", () => {
  const lpConv: Conversation = { ...conv, params: { logprobs: true } };
  const t = (s: string, lp = -0.1) => ({ t: s, lp });

  test("asks for logprobs only when the chat wants them and the provider supports them", async () => {
    const a1 = fakeAdapter([[{ type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(a1, { conv: lpConv }).deps);
    expect(a1.requests[0].logprobs).toBe(true);

    const a2 = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(a2).deps);
    expect(a2.requests[0].logprobs).toBeUndefined();

    const a3 = fakeAdapter([[{ type: "done", finishReason: "stop" }]]);
    await runTurn(makeDeps(a3, { conv: lpConv, cfg: { ...cfg(), kind: "anthropic" } }).deps);
    expect(a3.requests[0].logprobs).toBeUndefined();
  });

  test("tokens accumulate on the text part and are persisted with it", async () => {
    const adapter = fakeAdapter([
      [
        { type: "reasoning", delta: "hmm" },
        { type: "text", delta: "Hel" },
        { type: "tokens", tokens: [t("Hel", -0.05)] },
        { type: "text", delta: "lo!" },
        { type: "tokens", tokens: [t("lo"), t("!", -2)] },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const { deps, persisted } = makeDeps(adapter, { conv: lpConv });
    const final = await runTurn(deps);
    const text = final.parts.find((p) => p.type === "text")!;
    expect(text).toEqual({ type: "text", text: "Hello!", tokens: [t("Hel", -0.05), t("lo"), t("!", -2)] });
    expect(final.parts.find((p) => p.type === "reasoning")).not.toHaveProperty("tokens");
    expect(persisted[persisted.length - 1].parts.find((p) => p.type === "text")).toHaveProperty("tokens");
  });

  test("tokens that can't be aligned with the text are cut at the first mismatch", async () => {
    const adapter = fakeAdapter([
      [
        { type: "text", delta: "ab" },
        { type: "tokens", tokens: [t("a"), t("b")] },
        { type: "text", delta: "cd" },
        { type: "tokens", tokens: [t("X"), t("d")] },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const final = await runTurn(makeDeps(adapter, { conv: lpConv }).deps);
    const text = final.parts.find((p) => p.type === "text")!;
    expect(text).toMatchObject({ text: "abcd", tokens: [t("a"), t("b")], tokensTruncated: true });
  });

  test("collection stops at the per-message cap", async () => {
    const { MAX_TOKENS_PER_MESSAGE } = await import("./logprobs");
    const n = MAX_TOKENS_PER_MESSAGE + 5;
    const events: StreamEvent[] = [];
    for (let i = 0; i < n; i++) events.push({ type: "text", delta: "x" }, { type: "tokens", tokens: [t("x")] });
    events.push({ type: "done", finishReason: "stop" });
    // No per-event snapshots: cloning a growing message 16k times is quadratic.
    const final = await runTurn(makeDeps(fakeAdapter([events]), { conv: lpConv, onAssistant: () => {}, persist: async () => {} }).deps);
    const text = final.parts.find((p) => p.type === "text")!;
    expect(text.type === "text" && text.tokens?.length).toBe(MAX_TOKENS_PER_MESSAGE);
    expect(text).toMatchObject({ tokensTruncated: true });
    expect(text.type === "text" && text.text.length).toBe(n);
  });

  test("with a prefill the tokens start after it", async () => {
    const adapter = fakeAdapter([
      [
        { type: "text", delta: " world" },
        { type: "tokens", tokens: [t(" world")] },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const final = await runTurn(makeDeps(adapter, { conv: lpConv, prefill: "Hello" }).deps);
    expect(final.parts[0]).toEqual({ type: "text", text: "Hello world", tokens: [t(" world")], tokensStart: 5 });
  });

  test("continuing extends the token run of the continued text", async () => {
    const partial: Message = {
      id: "a0",
      conversationId: "c",
      role: "assistant",
      createdAt: 11,
      parentId: "u1",
      parts: [{ type: "text", text: "Once upon", tokens: [t("Once"), t(" upon")] }],
    };
    const adapter = fakeAdapter([
      [
        { type: "text", delta: " a time" },
        { type: "tokens", tokens: [t(" a"), t(" time")] },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const final = await runTurn(makeDeps(adapter, { conv: lpConv, continueFrom: partial }).deps);
    expect(final.parts[0]).toEqual({ type: "text", text: "Once upon a time", tokens: [t("Once"), t(" upon"), t(" a"), t(" time")] });
  });

  test("notice events are shown on the reply", async () => {
    const adapter = fakeAdapter([[{ type: "notice", message: "no logprobs here" }, { type: "text", delta: "x" }, { type: "done", finishReason: "stop" }]]);
    const final = await runTurn(makeDeps(adapter, { conv: lpConv }).deps);
    expect(final.meta?.notices).toEqual(["no logprobs here"]);
  });
});

describe("knowledge retrieval", () => {
  const ok: StreamEvent[] = [
    { type: "text", delta: "See [1]." },
    { type: "done", finishReason: "stop" },
  ];
  const retrieval = (tokens = 50) => ({
    block: "CONTEXT BLOCK",
    sources: [{ n: 1, doc: "guide.md", heading: "Setup", kbId: "kb", chunkId: 7, score: 0.03 }],
    tokens,
    notices: [],
  });

  test("excerpts go in front of the latest user message of the request only; sources land on the reply", async () => {
    const adapter = fakeAdapter([ok]);
    const retrieve = vi.fn(async () => retrieval());
    const history: Message[] = [
      { ...userMsg("first"), id: "u0" },
      { id: "a0", conversationId: "c", role: "assistant", createdAt: 11, parts: [{ type: "text", text: "r" }] },
      { ...userMsg("how do I install?"), id: "u1" },
    ];
    const { deps, persisted } = makeDeps(adapter, { tools: [], messages: history, retrieve });
    const final = await runTurn(deps);
    // query = the latest user text; hosted model without a window → default cap
    expect(retrieve).toHaveBeenCalledWith("how do I install?", 4000, deps.signal);
    const sent = adapter.requests[0].messages;
    expect(sent[2].parts).toEqual([{ type: "text", text: "CONTEXT BLOCK" }, { type: "text", text: "how do I install?" }]);
    expect(sent[0].parts).toEqual(history[0].parts);
    // the stored history is untouched
    expect(history[2].parts).toHaveLength(1);
    expect(final.meta?.sources).toEqual(retrieval().sources);
    expect(final.meta?.retrievedTokens).toBe(50);
    expect(persisted.at(-1)?.meta?.sources).toHaveLength(1);
  });

  test("the cap is 30% of the budget and excerpts count as fixed tokens for overflow", async () => {
    const adapter = fakeAdapter([ok]);
    // window 2000 → budget 1500 → cap 450
    const retrieve = vi.fn(async () => retrieval(450));
    const long = (c: string) => c.repeat(2000);
    const history: Message[] = [
      { id: "u0", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: long("0") }] },
      { id: "a0", conversationId: "c", role: "assistant", createdAt: 2, parts: [{ type: "text", text: long("r") }] },
      { id: "now", conversationId: "c", role: "user", createdAt: 3, parts: [{ type: "text", text: "and now?" }] },
    ];
    const { deps } = makeDeps(adapter, { cfg: cfg([{ id: "m", contextLength: 2000 }]), tools: [], messages: history, retrieve });
    const final = await runTurn(deps);
    expect(retrieve).toHaveBeenCalledWith("and now?", 450, deps.signal);
    // ~1160 tokens of history + 450 of excerpts exceed 1500 → the oldest turn is dropped
    expect(adapter.requests[0].messages.map((m) => m.id)).toEqual(["now"]);
    expect(final.meta?.contextDropped).toBe(2);
    // without excerpts everything fits
    const plain = fakeAdapter([ok]);
    await runTurn(makeDeps(plain, { cfg: cfg([{ id: "m", contextLength: 2000 }]), tools: [], messages: history }).deps);
    expect(plain.requests[0].messages).toHaveLength(3);
  });

  test("retrieval notices and failures are shown; the reply still runs", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, { tools: [], retrieve: async () => ({ ...retrieval(), notices: ["used keyword search only"] }) });
    expect((await runTurn(deps)).meta?.notices).toEqual(["used keyword search only"]);
    const failing = fakeAdapter([ok]);
    const r = await runTurn(makeDeps(failing, { tools: [], retrieve: async () => Promise.reject(new Error("db locked")) }).deps);
    expect(r.meta?.notices).toEqual(["Knowledge search failed: db locked"]);
    expect(r.meta?.sources).toBeUndefined();
    expect(failing.requests[0].messages[0].parts).toEqual([{ type: "text", text: "hi" }]);
  });

  test("nothing found or no text query: no retrieval in the request", async () => {
    const adapter = fakeAdapter([ok]);
    const { deps } = makeDeps(adapter, { tools: [], retrieve: async () => ({ block: "", sources: [], tokens: 0, notices: [] }) });
    const final = await runTurn(deps);
    expect(adapter.requests[0].messages[0].parts).toEqual([{ type: "text", text: "hi" }]);
    expect(final.meta?.sources).toBeUndefined();
    const retrieve = vi.fn();
    const onlyFile: Message = { ...userMsg(""), parts: [{ type: "file", name: "a.txt", mime: "text/plain", text: "x", size: 1 }] };
    await runTurn(makeDeps(fakeAdapter([ok]), { tools: [], messages: [onlyFile], retrieve }).deps);
    expect(retrieve).not.toHaveBeenCalled();
  });
});

describe("tool-call repair, validation and tool-round temperature", () => {
  const strictTool: Tool & { calls: unknown[] } = {
    calls: [],
    definition: {
      name: "get_weather",
      description: "weather",
      parameters: { type: "object", properties: { city: { type: "string" }, unit: { type: "string", enum: ["c", "f"] } }, required: ["city"] },
    },
    async run(args) {
      strictTool.calls.push(args);
      return `sunny in ${String(args.city)}`;
    },
  };
  beforeEach(() => {
    strictTool.calls.length = 0;
  });
  const call = (args: string, name = "get_weather"): StreamEvent[] => [
    { type: "tool_call", index: 0, id: "c1", name, argsDelta: args },
    { type: "done", finishReason: "tool_calls" },
  ];
  const answer: StreamEvent[] = [{ type: "text", delta: "done" }, { type: "done", finishReason: "stop" }];

  test("repaired arguments run the tool", async () => {
    const adapter = fakeAdapter([call("```json\n{'city': 'Oslo', 'unit': 'c',}\n```"), answer]);
    const { deps } = makeDeps(adapter, { tools: [strictTool] });
    const final = await runTurn(deps);
    expect(strictTool.calls).toEqual([{ city: "Oslo", unit: "c" }]);
    expect(final.meta?.error).toBeUndefined();
  });

  test("arguments that don't match the schema are sent back with the errors and the schema", async () => {
    const adapter = fakeAdapter([call('{"unit":"kelvin"}'), call('{"city":"Oslo"}'), answer]);
    const { deps, toolMessages } = makeDeps(adapter, { tools: [strictTool] });
    const final = await runTurn(deps);
    const first = toolMessages[0].parts[0] as Extract<Message["parts"][number], { type: "tool_result" }>;
    expect(first.isError).toBe(true);
    expect(first.content).toContain('missing required property "city"');
    expect(first.content).toContain('arguments.unit: must be one of "c", "f"');
    expect(first.content).toContain('"required":["city"]');
    expect(strictTool.calls).toEqual([{ city: "Oslo" }]);
    expect(final.parts.at(-1)).toEqual({ type: "text", text: "done" });
  });

  test(`after ${MAX_TOOL_REPAIRS} retries the turn stops with the error`, async () => {
    const adapter = fakeAdapter([call("{}"), call("{}"), call("{}"), answer]);
    const { deps, toolMessages } = makeDeps(adapter, { tools: [strictTool] });
    const final = await runTurn(deps);
    expect(adapter.requests).toHaveLength(MAX_TOOL_REPAIRS + 1);
    expect(toolMessages).toHaveLength(MAX_TOOL_REPAIRS + 1);
    expect(final.meta?.finishReason).toBe("tool_error");
    expect(final.meta?.error).toBe(
      'The model kept making invalid tool calls (3 attempts), so ZeeChat stopped. Last problem: invalid arguments for get_weather: arguments: missing required property "city"',
    );
  });

  test("lowers the temperature after a tool result on local providers only", async () => {
    const run = async (over: Partial<RunnerDeps>) => {
      const adapter = fakeAdapter([call('{"city":"Oslo"}'), answer]);
      await runTurn(makeDeps(adapter, { tools: [strictTool], ...over }).deps);
      return adapter.requests.map((r) => r.temperature);
    };
    const local = { ...cfg(), baseUrl: "http://localhost:8080/v1" };
    expect(await run({ cfg: local })).toEqual([undefined, 0.3]);
    expect(await run({ cfg: cfg() })).toEqual([undefined, undefined]);
    // a chat-pinned temperature wins
    expect(await run({ cfg: local, conv: { ...conv, params: { temperature: 0.9 } } })).toEqual([0.9, 0.9]);
    // never raised above the usual temperature; configurable; null = off
    const settings = (generation: Partial<typeof DEFAULT_SETTINGS.generation>) => ({ ...DEFAULT_SETTINGS, generation: { ...DEFAULT_SETTINGS.generation, ...generation } });
    expect(await run({ cfg: local, settings: settings({ temperature: 0.1 }) })).toEqual([0.1, 0.1]);
    expect(await run({ cfg: local, settings: settings({ temperature: 0.8, toolTemperature: 0.5 }) })).toEqual([0.8, 0.5]);
    expect(await run({ cfg: local, settings: settings({ temperature: 0.8, toolTemperature: null }) })).toEqual([0.8, 0.8]);
  });

  test("sends the llama.cpp slot on every round", async () => {
    const adapter = fakeAdapter([call('{"city":"Oslo"}'), answer]);
    await runTurn(makeDeps(adapter, { tools: [strictTool], idSlot: 2 }).deps);
    expect(adapter.requests.map((r) => r.idSlot)).toEqual([2, 2]);
  });
});
