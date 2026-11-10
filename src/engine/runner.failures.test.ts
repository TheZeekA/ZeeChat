// What the user ends up with (the persisted assistant message) when a provider fails mid-turn.
// Uses the real OpenAI adapter over a scripted transport, so the whole adapter → runner path is covered.

import { runTurn, type RunnerDeps } from "./runner";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import { __transport, type HttpEvent } from "./http";
import { openaiAdapter, __resetReasoningControl } from "./providers/openai";
import type { Conversation, Message, ProviderConfig } from "./types";
import type { Tool } from "./tools/types";
import { STREAM_IDLE_TIMEOUT_MS } from "./providers/common";

const conv: Conversation = { id: "c", title: "New chat", createdAt: 1, updatedAt: 1, providerId: "p", modelId: "m", pinned: false, archived: false };
const cfg: ProviderConfig = { id: "p", kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", hasApiKey: true, enabled: true, models: [] };
const user: Message = { id: "u1", conversationId: "c", role: "user", createdAt: 10, parts: [{ type: "text", text: "hi" }] };

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const enc = (s: string) => [...new TextEncoder().encode(s)];

/** Scripts one HttpEvent list per stream_request; cancel_request ends a stalled stream with "cancelled". */
function scriptHttp(rounds: HttpEvent[][], opts: { stall?: boolean } = {}) {
  let n = 0;
  let channel: { onmessage: (e: HttpEvent) => void } | undefined;
  const cmds: string[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    cmds.push(cmd);
    if (cmd === "stream_request") {
      channel = args.onEvent as { onmessage: (e: HttpEvent) => void };
      for (const e of rounds[Math.min(n++, rounds.length - 1)]) {
        await Promise.resolve();
        channel.onmessage(e);
      }
    } else if (cmd === "cancel_request" && opts.stall) {
      channel?.onmessage({ type: "error", message: "cancelled" });
    }
    return undefined;
  };
  return cmds;
}

function makeDeps(overrides: Partial<RunnerDeps> = {}) {
  const persisted: Message[] = [];
  const updates: Message[] = [];
  let ids = 0;
  const deps: RunnerDeps = {
    adapter: openaiAdapter,
    cfg,
    apiKey: "sk-test",
    settings: DEFAULT_SETTINGS,
    conv,
    messages: [user],
    tools: [],
    onAssistant: (m) => updates.push(structuredClone(m)),
    onToolMessage: () => {},
    persist: async (m) => {
      persisted.push(structuredClone(m));
    },
    signal: new AbortController().signal,
    now: () => 1000,
    newId: () => `id${++ids}`,
    ...overrides,
  };
  return { deps, persisted, updates };
}

const text = (m: Message) =>
  m.parts
    .filter((p): p is Extract<Message["parts"][number], { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");

beforeEach(() => __resetReasoningControl());

test("401 ends the turn with a readable error and is persisted", async () => {
  scriptHttp([
    [
      { type: "status", code: 401, headers: {} },
      { type: "chunk", data: enc('{"error":{"message":"Incorrect API key provided: sk-test.","type":"invalid_request_error"}}') },
      { type: "done" },
    ],
  ]);
  const { deps, persisted } = makeDeps();
  const final = await runTurn(deps);
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toBe("API key rejected by OpenAI: Incorrect API key provided: sk-test.");
  expect(persisted.at(-1)?.meta?.error).toBe(final.meta?.error);
});

test("connection refused ends the turn with a 'Can't reach' error", async () => {
  scriptHttp([[{ type: "error", message: "error sending request for url (https://api.openai.com/v1/chat/completions): tcp connect error: (os error 10061)" }]]);
  const final = await runTurn(makeDeps().deps);
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toMatch(/^Can't reach OpenAI at https:\/\/api\.openai\.com\/v1/);
});

test("mid-stream drop keeps the partial reply and records the error", async () => {
  scriptHttp([
    [
      { type: "status", code: 200, headers: {} },
      { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "Partial ans" } }] })) },
      { type: "error", message: "error decoding response body: connection reset" },
    ],
  ]);
  const { deps, persisted } = makeDeps();
  const final = await runTurn(deps);
  expect(text(final)).toBe("Partial ans");
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toMatch(/connection reset/);
  expect(text(persisted.at(-1)!)).toBe("Partial ans");
});

// Transport failures after the status line name the provider, like failures before it do.
test("mid-stream drop is described in plain English, not reqwest's wording", async () => {
  scriptHttp([
    [
      { type: "status", code: 200, headers: {} },
      { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "Partial" } }] })) },
      { type: "error", message: "error decoding response body: connection reset" },
    ],
  ]);
  const final = await runTurn(makeDeps().deps);
  expect(final.meta?.error).toBe("Connection to OpenAI lost mid-reply (connection reset)");
});

test("user abort mid-stream: partial text kept, finish 'aborted', no error shown", async () => {
  const ac = new AbortController();
  const cmds = scriptHttp([[{ type: "status", code: 200, headers: {} }, { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "Half" } }] })) }]], {
    stall: true,
  });
  const { deps } = makeDeps({
    signal: ac.signal,
    onAssistant: (m) => {
      if (text(m) === "Half") ac.abort();
    },
  });
  const final = await runTurn(deps);
  expect(cmds).toContain("cancel_request");
  expect(text(final)).toBe("Half");
  expect(final.meta?.finishReason).toBe("aborted");
  expect(final.meta?.error).toBeUndefined();
});

// An empty 200 stream (no tokens, no error) must not end as a blank assistant bubble.
test("empty 200 response produces an explanation, not a blank reply", async () => {
  scriptHttp([[{ type: "status", code: 200, headers: {} }, { type: "done" }]]);
  const final = await runTurn(makeDeps().deps);
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toBe("The model returned an empty reply.");
});

test("a complete stream with no content still explains the blank reply", async () => {
  scriptHttp([
    [
      { type: "status", code: 200, headers: {} },
      { type: "chunk", data: enc(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n") },
      { type: "done" },
    ],
  ]);
  const final = await runTurn(makeDeps().deps);
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toBe("The model returned an empty reply.");
});

test("a stream cut off before its end marker keeps the text and says it was cut off", async () => {
  scriptHttp([[{ type: "status", code: 200, headers: {} }, { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "Half" } }] })) }, { type: "done" }]]);
  const final = await runTurn(makeDeps().deps);
  expect(text(final)).toBe("Half");
  expect(final.meta?.finishReason).toBe("error");
  expect(final.meta?.error).toBe("The connection closed before the reply finished.");
});

test("a server that goes silent mid-reply is reported by name after the idle timeout", async () => {
  vi.useFakeTimers();
  try {
    scriptHttp([[{ type: "status", code: 200, headers: {} }, { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "Half" } }] })) }]], { stall: true });
    const turn = runTurn(makeDeps().deps);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    const final = await turn;
    expect(text(final)).toBe("Half");
    expect(final.meta?.finishReason).toBe("error");
    expect(final.meta?.error).toBe("OpenAI sent nothing for 5 minutes, so ZeeChat stopped waiting.");
  } finally {
    vi.useRealTimers();
  }
});

test("an error during the tool loop's second round keeps the tool round and records the error", async () => {
  const tool: Tool = {
    definition: { name: "calc", description: "math", parameters: { type: "object", properties: { x: { type: "string" } } } },
    run: async () => "42",
  };
  scriptHttp([
    [
      { type: "status", code: 200, headers: {} },
      {
        type: "chunk",
        data: enc(
          sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "calc", arguments: '{"x":"6*7"}' } }] }, finish_reason: "tool_calls" }] }) +
            "data: [DONE]\n\n",
        ),
      },
      { type: "done" },
    ],
    [
      { type: "status", code: 429, headers: { "retry-after": "20" } },
      { type: "chunk", data: enc('{"error":{"message":"Rate limit reached for requests","type":"requests"}}') },
      { type: "done" },
    ],
  ]);
  const final = await runTurn(makeDeps({ tools: [tool] }).deps);
  expect(final.parts.some((p) => p.type === "tool_call" && p.name === "calc")).toBe(true);
  expect(final.meta?.error).toMatch(/Rate limit reached/);
  expect(final.meta?.error).not.toMatch(/\[object Object\]|undefined/);
});

test("200k-character message goes through the runner without crashing", async () => {
  const big: Message = { ...user, parts: [{ type: "text", text: "word ".repeat(40_000) }] };
  scriptHttp([
    [
      { type: "status", code: 200, headers: {} },
      { type: "chunk", data: enc(sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n") },
      { type: "done" },
    ],
  ]);
  const final = await runTurn(makeDeps({ messages: [big] }).deps);
  // Either it is sent and answered, or the context policy stops it with a readable reason.
  if (final.meta?.error) expect(final.meta.finishReason).toBe("context_overflow");
  else expect(text(final)).toBe("ok");
});
