// Opt-in RunnerDeps / ToolContext parameters for agent turns (terminal client). Defaults keep chat behaviour.

import { estimateMessageTokens, estimateSystemTokens, estimateToolTokens, PRUNED_TOOL_RESULT } from "./context";
import { runTurn, CONTEXT_FULL_MESSAGE, CONTINUE_NOTE, OUT_OF_TOKENS_MESSAGE, MAX_TOOL_REPAIRS, MAX_TOOL_ROUNDS, type RunnerDeps } from "./runner";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import type { ChatRequest, Conversation, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "./types";
import type { Tool, ToolContext } from "./tools/types";

const conv: Conversation = { id: "c", title: "New chat", createdAt: 1, updatedAt: 1, providerId: "p", modelId: "m", pinned: false, archived: false };
const cfg: ProviderConfig = { id: "p", kind: "openai", name: "Fake", baseUrl: "http://x", hasApiKey: false, enabled: true, models: [] };
const user: Message = { id: "u1", conversationId: "c", role: "user", createdAt: 10, parts: [{ type: "text", text: "hi" }] };

/** Adapter that replays one script per chat() call and records every request. */
function fakeAdapter(scripts: StreamEvent[][]): ProviderAdapter & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let call = 0;
  return {
    kind: "openai",
    requests,
    listModels: async () => [],
    async *chat(_cfg, _key, req) {
      // A snapshot: req.messages may be the runner's own history array, which later rounds change.
      requests.push({ ...req, messages: [...req.messages] });
      for (const e of scripts[Math.min(call++, scripts.length - 1)]) yield e;
    },
  };
}

/** A non-lookup tool (the repeat guard never skips it) that records its calls and contexts. */
function recordingTool(name = "read_file", result: (args: Record<string, unknown>) => string = (a) => `contents of ${String(a.path)}`) {
  const calls: Array<{ args: Record<string, unknown>; ctx: ToolContext }> = [];
  const tool: Tool = {
    definition: { name, description: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    async run(args, ctx) {
      calls.push({ args, ctx });
      return result(args);
    },
  };
  return { tool, calls };
}

const callTool = (id: string, args: string, name = "read_file"): StreamEvent[] => [
  { type: "tool_call", index: 0, id, name, argsDelta: args },
  { type: "done", finishReason: "tool_calls" },
];
const answer = (text: string): StreamEvent[] => [{ type: "text", delta: text }, { type: "done", finishReason: "stop" }];
/** `n` rounds that each read a different file, then an answer. */
const reads = (n: number, last = answer("all done")): StreamEvent[][] => [
  ...Array.from({ length: n }, (_, i) => callTool(`r${i}`, JSON.stringify({ path: `f${i}.ts` }))),
  last,
];

function makeDeps(adapter: ProviderAdapter, overrides: Partial<RunnerDeps> = {}) {
  let ids = 0;
  const deps: RunnerDeps = {
    adapter,
    cfg,
    settings: DEFAULT_SETTINGS,
    conv,
    messages: [user],
    tools: [],
    onAssistant: () => {},
    onToolMessage: () => {},
    persist: async () => {},
    signal: new AbortController().signal,
    now: () => 1000,
    newId: () => `id${++ids}`,
    ...overrides,
  };
  return deps;
}

const textOf = (m: Message) =>
  m.parts
    .filter((p): p is Extract<Message["parts"][number], { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");

test("maxToolRounds allows more than 8 rounds", async () => {
  const { tool, calls } = recordingTool();
  const adapter = fakeAdapter(reads(12));
  const final = await runTurn(makeDeps(adapter, { tools: [tool], maxToolRounds: 20 }));
  expect(calls).toHaveLength(12);
  expect(adapter.requests).toHaveLength(13);
  expect(final.meta?.error).toBeUndefined();
  expect(final.meta?.notices).toBeUndefined();
  expect(textOf(final)).toBe("all done");
});

test("default still finalizes after 8 rounds", async () => {
  const { tool, calls } = recordingTool();
  const adapter = fakeAdapter(reads(12));
  const final = await runTurn(makeDeps(adapter, { tools: [tool] }));
  expect(MAX_TOOL_ROUNDS).toBe(8);
  expect(calls).toHaveLength(8);
  // 8 tool rounds + the tools-disabled finalization request (which gets another tool call: ignored).
  expect(adapter.requests).toHaveLength(9);
  expect(adapter.requests[8].toolChoice).toBe("none");
  expect(final.meta?.finishReason).toBe("tool_loop_limit");
  expect(final.meta?.error).toMatch(/^Tool loop limit reached \(8 rounds\)/);
});

test("maxToolRounds sets the budget and the limit text", async () => {
  const { tool, calls } = recordingTool();
  const adapter = fakeAdapter(reads(12));
  const final = await runTurn(makeDeps(adapter, { tools: [tool], maxToolRounds: 3 }));
  expect(calls).toHaveLength(3);
  expect(adapter.requests).toHaveLength(4);
  expect(final.meta?.error).toMatch(/^Tool loop limit reached \(3 rounds\)/);
});

test("maxStalledRounds 0 never finalizes on empty results", async () => {
  const { tool, calls } = recordingTool("read_file", () => "");
  const adapter = fakeAdapter(reads(5, answer("nothing there")));
  const final = await runTurn(makeDeps(adapter, { tools: [tool], maxStalledRounds: 0 }));
  expect(calls).toHaveLength(5);
  expect(adapter.requests).toHaveLength(6);
  expect(adapter.requests.every((r) => r.toolChoice === undefined)).toBe(true);
  expect(final.meta?.error).toBeUndefined();
  expect(textOf(final)).toBe("nothing there");

  // Default: finalized after 3 empty rounds.
  const { tool: t2, calls: c2 } = recordingTool("read_file", () => "");
  const a2 = fakeAdapter(reads(5, answer("nothing there")));
  await runTurn(makeDeps(a2, { tools: [t2] }));
  expect(c2).toHaveLength(3);
  expect(a2.requests[3].toolChoice).toBe("none");
});

test("maxToolRepairs raises the repair cap", async () => {
  const { tool, calls } = recordingTool();
  const bad = () => callTool("b", "{}");
  const script = [bad(), bad(), bad(), bad(), callTool("g", '{"path":"a.ts"}'), answer("fixed")];

  const final = await runTurn(makeDeps(fakeAdapter(script), { tools: [tool], maxToolRepairs: 5 }));
  expect(calls).toHaveLength(1);
  expect(final.meta?.error).toBeUndefined();
  expect(textOf(final)).toBe("fixed");

  // Default cap stops after MAX_TOOL_REPAIRS retries.
  const dflt = await runTurn(makeDeps(fakeAdapter(script), { tools: [recordingTool().tool] }));
  expect(dflt.meta?.finishReason).toBe("tool_error");
  expect(dflt.meta?.error).toContain(`(${MAX_TOOL_REPAIRS + 1} attempts)`);
});

test("serialToolCalls runs calls in order without overlap", async () => {
  const run = async (serial: boolean | undefined) => {
    const log: string[] = [];
    const tool: Tool = {
      definition: { name: "slow", description: "slow", parameters: { type: "object", properties: { n: { type: "string" } } } },
      async run(args) {
        log.push(`start ${String(args.n)}`);
        await new Promise((r) => setTimeout(r, 10));
        log.push(`end ${String(args.n)}`);
        return `done ${String(args.n)}`;
      },
    };
    const adapter = fakeAdapter([
      [
        { type: "tool_call", index: 0, id: "a", name: "slow", argsDelta: '{"n":"a"}' },
        { type: "tool_call", index: 1, id: "b", name: "slow", argsDelta: '{"n":"b"}' },
        { type: "done", finishReason: "tool_calls" },
      ],
      answer("ok"),
    ]);
    const toolMessages: Message[] = [];
    await runTurn(makeDeps(adapter, { tools: [tool], serialToolCalls: serial, onToolMessage: (m) => toolMessages.push(m) }));
    const results = toolMessages[0].parts.map((p) => (p.type === "tool_result" ? `${p.toolCallId}:${p.content}` : ""));
    return { log, results };
  };
  const serial = await run(true);
  expect(serial.log).toEqual(["start a", "end a", "start b", "end b"]);
  expect(serial.results).toEqual(["a:done a", "b:done b"]);
  const parallel = await run(undefined);
  expect(parallel.log).toEqual(["start a", "start b", "end a", "end b"]);
  expect(parallel.results).toEqual(["a:done a", "b:done b"]);
});

test("serialToolCalls does not start queued calls after the turn is stopped", async () => {
  const ctl = new AbortController();
  const ran: string[] = [];
  const tool: Tool = {
    definition: { name: "shell", description: "shell", parameters: { type: "object", properties: { n: { type: "string" } } } },
    async run(args) {
      ran.push(String(args.n));
      if (args.n === "a") ctl.abort();
      return `ran ${String(args.n)}`;
    },
  };
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "a", name: "shell", argsDelta: '{"n":"a"}' },
      { type: "tool_call", index: 1, id: "b", name: "shell", argsDelta: '{"n":"b"}' },
      { type: "done", finishReason: "tool_calls" },
    ],
    answer("ok"),
  ]);
  const toolMessages: Message[] = [];
  const final = await runTurn(
    makeDeps(adapter, { tools: [tool], serialToolCalls: true, signal: ctl.signal, onToolMessage: (m) => toolMessages.push(m) }),
  );
  expect(ran).toEqual(["a"]);
  expect(final.meta?.finishReason).toBe("aborted");
  // Every call keeps its result.
  expect(toolMessages[0].parts).toEqual([
    { type: "tool_result", toolCallId: "a", name: "shell", content: "ran a", isError: false },
    { type: "tool_result", toolCallId: "b", name: "shell", content: "Error: cancelled", isError: true },
  ]);
  expect(final.parts.filter((p) => p.type === "tool_call").map((p) => (p.type === "tool_call" ? p.status : ""))).toEqual(["done", "error"]);
});

test("serialToolCalls keeps batch-duplicate handling for lookups", async () => {
  let runs = 0;
  const search: Tool = {
    definition: { name: "web_search", description: "search", parameters: { type: "object", properties: { query: { type: "string" } } } },
    async run(args) {
      runs++;
      return `results for ${String(args.query)}`;
    },
  };
  const adapter = fakeAdapter([
    [
      { type: "tool_call", index: 0, id: "a", name: "web_search", argsDelta: '{"query":"rust"}' },
      { type: "tool_call", index: 1, id: "b", name: "web_search", argsDelta: '{"query":"rust"}' },
      { type: "done", finishReason: "tool_calls" },
    ],
    answer("ok"),
  ]);
  const toolMessages: Message[] = [];
  await runTurn(makeDeps(adapter, { tools: [search], serialToolCalls: true, onToolMessage: (m) => toolMessages.push(m) }));
  expect(runs).toBe(1);
  const parts = toolMessages[0].parts.filter((p) => p.type === "tool_result");
  expect(parts.map((p) => p.toolCallId)).toEqual(["a", "b"]);
  expect(parts[1].content).toContain("You already made this exact web_search call");
  expect(parts[1].content).toContain("results for rust");
});

test("systemPrompt replaces the built prompt", async () => {
  const { tool } = recordingTool();
  const settings = { ...DEFAULT_SETTINGS, customInstructions: "CUSTOM INSTRUCTIONS" };
  const adapter = fakeAdapter([callTool("r", '{"path":"a.ts"}'), answer("ok")]);
  await runTurn(
    makeDeps(adapter, { tools: [tool], settings, conv: { ...conv, systemPrompt: "CHAT PROMPT" }, systemPrompt: "You are a coding agent." }),
  );
  for (const req of adapter.requests) expect(req.system).toBe("You are a coding agent.");

  // Default: built from the settings, the chat's prompt and the tool guidance.
  const a2 = fakeAdapter([answer("ok")]);
  await runTurn(makeDeps(a2, { tools: [tool], settings }));
  expect(a2.requests[0].system).toContain("CUSTOM INSTRUCTIONS");
});

test("tools receive the turn signal and call id", async () => {
  const { tool, calls } = recordingTool();
  const signal = new AbortController().signal;
  const adapter = fakeAdapter([callTool("call_42", '{"path":"a.ts"}'), answer("ok")]);
  await runTurn(makeDeps(adapter, { tools: [tool], signal }));
  expect(calls).toHaveLength(1);
  expect(calls[0].ctx.signal).toBe(signal);
  expect(calls[0].ctx.callId).toBe("call_42");
  expect(calls[0].ctx.settings).toBe(DEFAULT_SETTINGS);
  expect(calls[0].ctx.conversation).toEqual({ id: conv.id, projectId: undefined });
});

test("tools learn the chat's project (file tools are confined to it)", async () => {
  const { tool, calls } = recordingTool();
  const adapter = fakeAdapter([callTool("c1", '{"path":"a.ts"}'), answer("ok")]);
  await runTurn(makeDeps(adapter, { tools: [tool], conv: { ...conv, projectId: "p1" } }));
  expect(calls[0].ctx.conversation).toEqual({ id: conv.id, projectId: "p1" });
});

// ---- in-turn pruning and context-overflow retry -------------------------------------

/** Tool results of the request, in order (PRUNED_TOOL_RESULT where pruned). */
const resultsIn = (req: ChatRequest) => req.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [p.content] : [])));
const prunedIn = (req: ChatRequest) => resultsIn(req).filter((c) => c === PRUNED_TOOL_RESULT).length;
const overflowEvent = (): StreamEvent[] => [{ type: "error", message: "This model's maximum context length is 8192 tokens. Please reduce the length of the messages." }];
/** 1,400-character tool results (~400 tokens each). */
const bigRead = () => recordingTool("read_file", (a) => `${String(a.path)} `.padEnd(1400, "x"));

test("pruneToolResults keeps a long turn going", async () => {
  // contextLength 2700 → budget 2025 (25% reserved): four ~417-token rounds fit, the fifth only after pruning.
  const small: ProviderConfig = { ...cfg, models: [{ id: "m", contextLength: 2700 }] };
  const run = async (pruneToolResults?: boolean) => {
    const { tool } = bigRead();
    const adapter = fakeAdapter(reads(7));
    const final = await runTurn(makeDeps(adapter, { cfg: small, tools: [tool], systemPrompt: "sys", maxToolRounds: 10, pruneToolResults }));
    return { adapter, final };
  };
  const { adapter, final } = await run(true);
  expect(adapter.requests).toHaveLength(8);
  for (let i = 0; i < 5; i++) expect(prunedIn(adapter.requests[i])).toBe(0);
  expect(resultsIn(adapter.requests[5])).toHaveLength(5);
  expect(prunedIn(adapter.requests[5])).toBeGreaterThan(0);
  expect(resultsIn(adapter.requests[5])[0]).toBe(PRUNED_TOOL_RESULT);
  // The newest result is never pruned first.
  expect(resultsIn(adapter.requests[5])[4]).not.toBe(PRUNED_TOOL_RESULT);
  expect(final.meta?.error).toBeUndefined();
  expect(textOf(final)).toBe("all done");

  // Default: sent unpruned (the desktop behaviour).
  const dflt = await run(undefined);
  expect(dflt.adapter.requests.every((r) => prunedIn(r) === 0)).toBe(true);
});

test("pruneToolResults ends the turn when even pruned output does not fit", async () => {
  // The first request fits with 20 tokens to spare; the second adds a call and a result (pruned: ~40 tokens).
  const { tool } = bigRead();
  const first = estimateSystemTokens("sys") + estimateToolTokens([tool.definition]) + estimateMessageTokens(user);
  const tiny: ProviderConfig = { ...cfg, models: [{ id: "m", contextLength: Math.floor(((first + 20) * 4) / 3) }] };
  const adapter = fakeAdapter(reads(3));
  const final = await runTurn(makeDeps(adapter, { cfg: tiny, tools: [tool], systemPrompt: "sys", pruneToolResults: true }));
  expect(adapter.requests).toHaveLength(1);
  expect(textOf(final)).toBe(CONTEXT_FULL_MESSAGE);
  expect(final.meta?.error).toBeUndefined();
  expect(final.meta?.finishReason).toBe("context_overflow");
});

test("overflow error triggers one pruned retry", async () => {
  const { tool } = bigRead();
  const adapter = fakeAdapter([...reads(4).slice(0, 4), overflowEvent(), answer("all done")]);
  const final = await runTurn(makeDeps(adapter, { tools: [tool], pruneToolResults: true }));
  expect(adapter.requests).toHaveLength(6);
  expect(prunedIn(adapter.requests[4])).toBe(0);
  // The older half of the four results is pruned; the failed request is re-sent, nothing else.
  expect(resultsIn(adapter.requests[5]).map((c) => c === PRUNED_TOOL_RESULT)).toEqual([true, true, false, false]);
  expect(final.meta?.error).toBeUndefined();
  expect(final.meta?.finishReason).toBe("stop");
  expect(textOf(final)).toBe("all done");
});

test("second overflow ends the turn with CONTEXT_FULL_MESSAGE", async () => {
  const { tool } = bigRead();
  const scripts = [...reads(2).slice(0, 2), overflowEvent()];
  // The retry fails by throwing (the adapters' other way to report a failed request).
  const requests: ChatRequest[] = [];
  const adapter: ProviderAdapter = {
    kind: "openai",
    listModels: async () => [],
    async *chat(_cfg, _key, req) {
      requests.push({ ...req, messages: [...req.messages] });
      const script = scripts[requests.length - 1];
      if (!script) throw new Error("Error 400: prompt is too long: 9000 tokens > 8192 maximum");
      for (const e of script) yield e;
    },
  };
  const final = await runTurn(makeDeps(adapter, { tools: [tool], pruneToolResults: true }));
  expect(requests).toHaveLength(4);
  expect(prunedIn(requests[3])).toBe(1);
  expect(textOf(final)).toBe(`${CONTEXT_FULL_MESSAGE}\n\n(Provider said: Error 400: prompt is too long: 9000 tokens > 8192 maximum)`);
  expect(final.meta?.error).toBeUndefined();
  expect(final.meta?.finishReason).toBe("context_overflow");
});

test("a turn ended as context-full after a provider error keeps the provider's message", async () => {
  // Not a context overflow, but it matches CONTEXT_OVERFLOW_RE ("maximum number of tokens"): the real
  // error must not be lost behind CONTEXT_FULL_MESSAGE.
  const msg = "Invalid argument: max_tokens exceeds the maximum number of tokens allowed for this model (8192).";
  const adapter = fakeAdapter([[{ type: "error", message: msg }]]);
  const final = await runTurn(makeDeps(adapter, { pruneToolResults: true }));
  expect(textOf(final)).toBe(`${CONTEXT_FULL_MESSAGE}\n\n(Provider said: ${msg})`);
  expect(final.meta?.finishReason).toBe("context_overflow");
});

test("an overflow that is retried never shows its error", async () => {
  const { tool } = bigRead();
  const adapter = fakeAdapter([...reads(2).slice(0, 2), overflowEvent(), answer("all done")]);
  const errors: string[] = [];
  const final = await runTurn(
    makeDeps(adapter, { tools: [tool], pruneToolResults: true, onAssistant: (m) => m.meta?.error && errors.push(m.meta.error) }),
  );
  expect(adapter.requests).toHaveLength(4);
  expect(errors).toEqual([]);
  expect(textOf(final)).toBe("all done");
});

test("an overflow error after output still surfaces with pruneToolResults", async () => {
  const { tool } = bigRead();
  const partial: StreamEvent[] = [{ type: "text", delta: "partial" }, ...overflowEvent()];
  const adapter = fakeAdapter([...reads(1).slice(0, 1), partial]);
  const final = await runTurn(makeDeps(adapter, { tools: [tool], pruneToolResults: true }));
  expect(adapter.requests).toHaveLength(2);
  expect(final.meta?.error).toMatch(/maximum context length/);
  expect(final.meta?.finishReason).toBe("error");
});

test("CONTEXT_FULL_MESSAGE starts a new paragraph after earlier text", async () => {
  const { tool } = bigRead();
  const chatty: StreamEvent[] = [{ type: "text", delta: "Reading it." }, ...callTool("r0", '{"path":"a.ts"}')];
  const adapter = fakeAdapter([chatty, overflowEvent()]);
  const final = await runTurn(makeDeps(adapter, { tools: [tool], pruneToolResults: true }));
  expect(adapter.requests).toHaveLength(3);
  expect(textOf(final)).toBe(`Reading it.\n\n${CONTEXT_FULL_MESSAGE}\n\n(Provider said: ${(overflowEvent()[0] as { message: string }).message})`);
  expect(final.meta?.error).toBeUndefined();
});

test("without the option the overflow error surfaces as today", async () => {
  const { tool } = bigRead();
  const adapter = fakeAdapter([...reads(2).slice(0, 2), overflowEvent(), answer("never")]);
  const final = await runTurn(makeDeps(adapter, { tools: [tool] }));
  expect(adapter.requests).toHaveLength(3);
  expect(final.meta?.error).toBe("This model's maximum context length is 8192 tokens. Please reduce the length of the messages.");
  expect(final.meta?.finishReason).toBe("error");
  expect(textOf(final)).toBe("");
});

describe("retryEmptyReply", () => {
  const empty = (reason = "end_turn"): StreamEvent[] => [{ type: "done", finishReason: reason }];
  const lastText = (req: ChatRequest) => {
    const m = req.messages[req.messages.length - 1];
    return m.role === "user" ? textOf(m) : "";
  };

  test("an empty tool round is asked once more with a note after the tool results, then answers", async () => {
    const { tool } = recordingTool();
    const adapter = fakeAdapter([callTool("r0", JSON.stringify({ path: "a.ts" })), empty(), answer("here it is")]);
    const final = await runTurn(makeDeps(adapter, { tools: [tool], retryEmptyReply: true }));
    expect(final.meta?.error).toBeUndefined();
    expect(textOf(final)).toBe("here it is");
    expect(adapter.requests).toHaveLength(3);
    expect(lastText(adapter.requests[2])).toBe(CONTINUE_NOTE);
    // The note is only in that request: it is never part of the kept conversation.
    expect(final.parts.some((p) => p.type === "text" && p.text.includes("Please continue"))).toBe(false);
  });

  test("still empty after the note: the error names an unusual stop reason", async () => {
    const { tool } = recordingTool();
    const adapter = fakeAdapter([callTool("r0", JSON.stringify({ path: "a.ts" })), empty("refusal"), empty("refusal")]);
    const final = await runTurn(makeDeps(adapter, { tools: [tool], retryEmptyReply: true }));
    expect(adapter.requests).toHaveLength(3);
    expect(final.meta?.error).toBe("The model returned an empty reply (stop reason: refusal).");
  });

  test("off by default, and never for the first round", async () => {
    const { tool } = recordingTool();
    const off = fakeAdapter([callTool("r0", JSON.stringify({ path: "a.ts" })), empty("refusal")]);
    expect((await runTurn(makeDeps(off, { tools: [tool] }))).meta?.error).toBe("The model returned an empty reply.");
    expect(off.requests).toHaveLength(2);
    const first = fakeAdapter([empty()]);
    expect((await runTurn(makeDeps(first, { tools: [tool], retryEmptyReply: true }))).meta?.error).toBe("The model returned an empty reply.");
    expect(first.requests).toHaveLength(1);
  });
});

test("retryEmptyReply: an empty reply cut off by max_tokens isn't re-asked and says why", async () => {
  const { tool } = recordingTool();
  const adapter = fakeAdapter([callTool("r0", JSON.stringify({ path: "a.ts" })), [{ type: "done", finishReason: "max_tokens" }]]);
  const final = await runTurn(makeDeps(adapter, { tools: [tool], retryEmptyReply: true }));
  expect(adapter.requests).toHaveLength(2);
  expect(final.meta?.error).toBe(OUT_OF_TOKENS_MESSAGE);
});
