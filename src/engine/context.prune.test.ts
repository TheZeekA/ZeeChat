// In-turn pruning of tool output (agent turns that outgrow the context window).

import { CONTEXT_OVERFLOW_RE, PRUNED_TOOL_RESULT, pruneOlderTurnToolResults, pruneTurnToolResults, type TokenCounter } from "./context";
import type { Message } from "./types";

let n = 0;
const msg = (role: Message["role"], parts: Message["parts"]): Message => ({ id: `m${++n}`, conversationId: "c", role, createdAt: n, parts });
const user = (text: string) => msg("user", [{ type: "text", text }]);
const call = (id: string) => msg("assistant", [{ type: "tool_call", id, name: "read_file", args: { path: id }, status: "done" }]);
const result = (id: string, content: string) => msg("tool", [{ type: "tool_result", toolCallId: id, name: "read_file", content }]);

/** 1 token per character of tool output, 1 per other message: easy budget math. */
const count: TokenCounter = (m) =>
  m.parts.reduce((t, p) => t + (p.type === "tool_result" ? p.content.length : 0), 0) || 1;

const big = (c: string) => c.repeat(1000);
const contentOf = (m: Message) => (m.parts[0].type === "tool_result" ? m.parts[0].content : undefined);

/** An earlier turn (with its own tool output) and a current turn with three 1000-token results. */
function history() {
  return [
    user("earlier"),
    call("e1"),
    result("e1", big("e")),
    msg("assistant", [{ type: "text", text: "earlier answer" }]),
    user("now"),
    call("a"),
    result("a", big("a")),
    call("b"),
    result("b", big("b")),
    call("c"),
    result("c", big("c")),
  ];
}

test("prunes oldest tool results first", () => {
  const h = history();
  // 7 (non-tool) + 1000 (earlier) + 3000 (current) = 4007 tokens; a prune saves 1000 - 61. 2200 needs two.
  const r = pruneTurnToolResults(h, { budget: 2200, fixed: 0, count });
  expect(r.pruned).toBe(2);
  expect(r.fits).toBe(true);
  expect(r.messages.map(contentOf)).toEqual([
    undefined,
    undefined,
    big("e"),
    undefined,
    undefined,
    undefined,
    PRUNED_TOOL_RESULT,
    undefined,
    PRUNED_TOOL_RESULT,
    undefined,
    big("c"),
  ]);
});

test("returns the input when it already fits", () => {
  const h = history();
  const r = pruneTurnToolResults(h, { budget: 5000, fixed: 0, count });
  expect(r).toEqual({ messages: h, pruned: 0, fits: true });
  expect(r.messages).toBe(h);
});

test("counts fixed tokens against the budget", () => {
  const r = pruneTurnToolResults(history(), { budget: 4000, fixed: 100, count });
  expect(r.pruned).toBe(1);
  expect(r.fits).toBe(true);
});

test("never touches earlier turns", () => {
  const h = history();
  const r = pruneTurnToolResults(h, { budget: 10, fixed: 0, count });
  expect(r.messages[2]).toBe(h[2]);
  expect(contentOf(r.messages[2])).toBe(big("e"));
  expect(r.messages.slice(0, 6)).toEqual(h.slice(0, 6));
});

test("keeps every tool message (pairing intact)", () => {
  const h = history();
  const r = pruneTurnToolResults(h, { budget: 10, fixed: 0, count });
  expect(r.messages).toHaveLength(h.length);
  expect(r.messages.map((m) => [m.id, m.role])).toEqual(h.map((m) => [m.id, m.role]));
  for (let i = 0; i < h.length; i++) {
    const p = r.messages[i].parts[0];
    const q = h[i].parts[0];
    if (p.type === "tool_result" && q.type === "tool_result") {
      expect(p.toolCallId).toBe(q.toolCallId);
      expect(p.name).toBe(q.name);
    }
  }
});

test("does not mutate input", () => {
  const h = history();
  const snapshot = structuredClone(h);
  pruneTurnToolResults(h, { budget: 10, fixed: 0, count });
  pruneOlderTurnToolResults(h);
  expect(h).toEqual(snapshot);
});

test("reports fits false when pruning everything is not enough", () => {
  const h = history();
  const r = pruneTurnToolResults(h, { budget: 10, fixed: 0, count });
  expect(r.pruned).toBe(3);
  expect(r.fits).toBe(false);
  expect(r.messages.slice(5).map(contentOf).filter(Boolean)).toEqual([PRUNED_TOOL_RESULT, PRUNED_TOOL_RESULT, PRUNED_TOOL_RESULT]);
});

test("skips results that are already pruned", () => {
  const first = pruneTurnToolResults(history(), { budget: 3100, fixed: 0, count });
  expect(first.pruned).toBe(1);
  const again = pruneTurnToolResults(first.messages, { budget: 10, fixed: 0, count });
  expect(again.pruned).toBe(2);
});

test("prunes every result of a multi-call tool message", () => {
  const h = [user("now"), call("a"), msg("tool", [
    { type: "tool_result", toolCallId: "a", name: "read_file", content: big("a") },
    { type: "tool_result", toolCallId: "b", name: "read_file", content: big("b"), isError: true },
  ])];
  const r = pruneTurnToolResults(h, { budget: 10, fixed: 0, count });
  expect(r.messages[2].parts).toEqual([
    { type: "tool_result", toolCallId: "a", name: "read_file", content: PRUNED_TOOL_RESULT },
    { type: "tool_result", toolCallId: "b", name: "read_file", content: PRUNED_TOOL_RESULT, isError: true },
  ]);
});

test("pruneOlderTurnToolResults prunes the older half (rounded up) of the unpruned results", () => {
  const h = history();
  const r = pruneOlderTurnToolResults(h);
  expect(r.pruned).toBe(2);
  expect(r.messages.map(contentOf).slice(5)).toEqual([undefined, PRUNED_TOOL_RESULT, undefined, PRUNED_TOOL_RESULT, undefined, big("c")]);
  expect(r.messages[2]).toBe(h[2]);
  const again = pruneOlderTurnToolResults(r.messages);
  expect(again.pruned).toBe(1);
  expect(pruneOlderTurnToolResults(again.messages)).toEqual({ messages: again.messages, pruned: 0 });
});

test("CONTEXT_OVERFLOW_RE recognises providers' too-long errors", () => {
  for (const msg of [
    "This model's maximum context length is 8192 tokens. Please reduce the length of the messages.",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "input is too long for requested model",
    "too many tokens in the request",
    "the request exceeds the model's context window",
    // llama.cpp server
    "request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it",
    // Gemini
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
  ]) {
    expect(CONTEXT_OVERFLOW_RE.test(msg)).toBe(true);
  }
  for (const msg of ["Error 401: invalid API key", "rate limit exceeded", "model not found"]) expect(CONTEXT_OVERFLOW_RE.test(msg)).toBe(false);
});
