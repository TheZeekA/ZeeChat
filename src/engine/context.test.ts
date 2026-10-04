import {
  calibrationRatio,
  contextBudget,
  countDroppedTurns,
  droppedNotice,
  estimateMessageTokens,
  estimateTokens,
  fitToContext,
  IMAGE_TOKENS,
  expectedKnowledgeTokens,
  measureContext,
  MESSAGE_OVERHEAD,
  overflowPolicyFor,
  planSummary,
  promptTextOf,
  reservedOutput,
  summaryAllowance,
  withSummary,
} from "./context";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import type { Message, Part } from "./types";

let seq = 0;
const msg = (role: Message["role"], parts: Part[] | string, extra: Partial<Message> = {}): Message => ({
  id: extra.id ?? `m${++seq}`,
  conversationId: "c",
  role,
  createdAt: seq,
  parts: typeof parts === "string" ? [{ type: "text", text: parts }] : parts,
  ...extra,
});

/** Counter where every message costs 100 tokens unless its text says otherwise ("#250"). */
const count = (m: Message) => {
  const t = promptTextOf(m);
  const n = /#(\d+)/.exec(t);
  return n ? Number(n[1]) : 100;
};

/** n user/assistant turns: u0 a0 u1 a1 … (100 tokens each). */
const turns = (n: number) => Array.from({ length: n }, (_, i) => [msg("user", `q${i}`, { id: `u${i}` }), msg("assistant", `a${i}`, { id: `a${i}` })]).flat();

describe("estimates", () => {
  test("chars / 3.5, images 768, per-message overhead", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcdefg")).toBe(2);
    const m = msg("user", [
      { type: "text", text: "a".repeat(35) },
      { type: "image", mime: "image/png", data: "x" },
    ]);
    expect(estimateMessageTokens(m)).toBe(MESSAGE_OVERHEAD + 10 + IMAGE_TOKENS);
  });

  test("prompt text never includes reasoning but does include files, tool calls and results", () => {
    const a = msg("assistant", [
      { type: "reasoning", text: "SECRET THOUGHTS" },
      { type: "text", text: "answer" },
      { type: "tool_call", id: "t1", name: "calc", args: { x: 1 }, status: "done" },
    ]);
    expect(promptTextOf(a)).not.toContain("SECRET");
    expect(promptTextOf(a)).toContain('calc {"x":1}');
    const u = msg("user", [{ type: "file", name: "a.txt", mime: "text/plain", text: "DATA", size: 4 }]);
    expect(promptTextOf(u)).toContain("DATA");
    const t = msg("tool", [{ type: "tool_result", toolCallId: "t1", name: "calc", content: "RESULT" }]);
    expect(promptTextOf(t)).toBe("RESULT");
  });
});

describe("budget math", () => {
  test("reserved output = maxTokens, else min(2048, 25% of the window)", () => {
    expect(reservedOutput(8192)).toBe(2048);
    expect(reservedOutput(4096)).toBe(1024);
    expect(reservedOutput(32768)).toBe(2048);
    expect(reservedOutput(8192, 500)).toBe(500);
    expect(reservedOutput(1000, 5000)).toBe(1000);
    expect(contextBudget(8192)).toBe(6144);
    expect(contextBudget(8192, 1000)).toBe(7192);
    expect(contextBudget(1000, 5000)).toBe(0);
  });

  test("summary allowance is 10% of the budget, 64..1024", () => {
    expect(summaryAllowance(6000)).toBe(600);
    expect(summaryAllowance(100_000)).toBe(1024);
    expect(summaryAllowance(100)).toBe(64);
  });

  test("overflow policy: chat overrides the global default", () => {
    expect(overflowPolicyFor(undefined, DEFAULT_SETTINGS)).toBe("truncate");
    expect(overflowPolicyFor({ params: { overflow: "stop" } }, DEFAULT_SETTINGS)).toBe("stop");
    const s = { ...DEFAULT_SETTINGS, generation: { ...DEFAULT_SETTINGS.generation, overflow: "summarize" as const } };
    expect(overflowPolicyFor({}, s)).toBe("summarize");
  });
});

describe("fitToContext", () => {
  test("returns the history untouched when it fits", () => {
    const h = turns(3);
    const r = fitToContext(h, { budget: 1000, fixed: 100, count });
    expect(r.messages).toBe(h);
    expect(r.dropped).toEqual([]);
    expect(r.tokens).toBe(700);
    expect(r.fits).toBe(true);
  });

  test("drops whole oldest turns in chunks of at least 25% of the budget", () => {
    const h = turns(10); // 2000 tokens
    // budget 1900: 100 over → rounded up to one chunk (475) → whole 200-token turns until ≥ 475 → 3 turns.
    const r = fitToContext(h, { budget: 1900, fixed: 0, count });
    expect(r.dropped.map((m) => m.id)).toEqual(["u0", "a0", "u1", "a1", "u2", "a2"]);
    expect(r.messages[0].id).toBe("u3");
    expect(r.tokens).toBe(1400);
    expect(r.total).toBe(2000);
    expect(r.fits).toBe(true);
    expect(countDroppedTurns(r.dropped)).toBe(6);
  });

  test("the kept prefix stays the same while later turns are added (cache stability)", () => {
    const opts = { budget: 1900, fixed: 0, count };
    let h = turns(10);
    const first = fitToContext(h, opts).messages[0].id;
    expect(first).toBe("u3");
    // 2,200 tokens: still within one chunk of slack → same prefix.
    h = [...h, msg("user", "q10", { id: "u10" }), msg("assistant", "a10", { id: "a10" })];
    expect(fitToContext(h, opts).messages[0].id).toBe("u3");
    // 2,400 tokens: the next chunk goes in one step (two turns), not one turn per request.
    h = [...h, msg("user", "q11", { id: "u11" }), msg("assistant", "a11", { id: "a11" })];
    expect(fitToContext(h, opts).messages[0].id).toBe("u5");
    h = [...h, msg("user", "q12", { id: "u12" })];
    expect(fitToContext(h, opts).messages[0].id).toBe("u5");
  });

  test("never drops the latest user turn, pinned messages or system messages", () => {
    const h = [
      msg("system", "sys", { id: "s" }),
      ...turns(4),
      msg("user", "latest #900", { id: "last" }),
    ];
    h[1] = { ...h[1], meta: { pinned: true } }; // u0 pinned
    const r = fitToContext(h, { budget: 1000, fixed: 0, count });
    const kept = r.messages.map((m) => m.id);
    expect(kept).toContain("s");
    expect(kept).toContain("u0");
    expect(kept).toContain("last");
    expect(kept).not.toContain("a0");
    expect(kept).not.toContain("u3");
    expect(r.fits).toBe(false); // 100 + 100 + 900 > 1000 even after dropping everything else
  });

  test("keeps assistant tool calls together with their tool results", () => {
    const call: Part = { type: "tool_call", id: "t1", name: "search", args: {}, status: "done" };
    const h = [
      msg("user", "q0", { id: "u0" }),
      msg("assistant", [call], { id: "a0" }),
      msg("tool", [{ type: "tool_result", toolCallId: "t1", name: "search", content: "r" }], { id: "t0" }),
      msg("assistant", "answer", { id: "a0b" }),
      msg("user", "q1", { id: "u1" }),
    ];
    // Pinning the tool result keeps its assistant too; never an orphan.
    const pinned = h.map((m) => (m.id === "t0" ? { ...m, meta: { pinned: true } } : m));
    const r = fitToContext(pinned, { budget: 350, fixed: 0, count });
    expect(r.messages.map((m) => m.id)).toEqual(["a0", "t0", "u1"]);
    // Unpinned: the pair goes as a unit.
    const r2 = fitToContext(h, { budget: 150, fixed: 0, count });
    expect(r2.messages.map((m) => m.id)).toEqual(["u1"]);
    expect(r2.dropped.map((m) => m.id)).toEqual(["u0", "a0", "t0", "a0b"]);
    expect(countDroppedTurns(r2.dropped)).toBe(3);
  });

  test("the latest turn's own tool rounds are protected", () => {
    const call: Part = { type: "tool_call", id: "t1", name: "search", args: {}, status: "done" };
    const h = [
      ...turns(3),
      msg("user", "now", { id: "now" }),
      msg("assistant", [call], { id: "ac" }),
      msg("tool", [{ type: "tool_result", toolCallId: "t1", name: "search", content: "r" }], { id: "tr" }),
    ];
    const r = fitToContext(h, { budget: 400, fixed: 0, count });
    expect(r.messages.map((m) => m.id)).toEqual(["now", "ac", "tr"]);
  });

  test("fixed tokens (system prompt, tools) count against the budget", () => {
    const h = turns(2);
    expect(fitToContext(h, { budget: 400, fixed: 0, count }).dropped).toEqual([]);
    expect(fitToContext(h, { budget: 400, fixed: 50, count }).dropped.map((m) => m.id)).toEqual(["u0", "a0"]);
  });

  test("notice wording", () => {
    expect(droppedNotice(1, false)).toBe("1 earlier message was left out to fit the context window.");
    expect(droppedNotice(4, true)).toBe("4 earlier messages were summarized to fit the context window.");
  });
});

describe("summaries", () => {
  const dropped = turns(3);

  test("plan: none / fresh / reuse / extend / rebuild", () => {
    expect(planSummary([], undefined)).toEqual({ kind: "none" });
    expect(planSummary(dropped, undefined)).toEqual({ kind: "summarize", messages: dropped });
    const covering = { text: "S", throughId: "a2", createdAt: 1 };
    expect(planSummary(dropped, covering)).toEqual({ kind: "reuse", summary: covering });
    const older = { text: "OLD", throughId: "a0", createdAt: 1 };
    expect(planSummary(dropped, older)).toEqual({ kind: "summarize", messages: dropped.slice(2), previous: "OLD" });
    const stale = { text: "X", throughId: "gone", createdAt: 1 };
    expect(planSummary(dropped, stale)).toEqual({ kind: "summarize", messages: dropped });
  });

  test("summary is appended after the system prompt", () => {
    expect(withSummary("Be terse.", " recap ")).toMatch(/^Be terse\.\n\nSummary of the earlier part[^\n]*\n<conversation_summary>\nrecap\n<\/conversation_summary>$/);
    expect(withSummary(undefined, "recap").startsWith("Summary of the earlier part")).toBe(true);
  });
});

describe("calibration", () => {
  test("uses the stored prompt estimate of the last reply", () => {
    const h = [msg("user", "x"), msg("assistant", "y", { meta: { model: "m", tokensIn: 300, promptEstimate: 200 } }), msg("user", "z")];
    expect(calibrationRatio(h, "m", 0)).toBe(1.5);
    expect(calibrationRatio(h, "other", 0)).toBeUndefined();
  });

  test("falls back to re-estimating the prefix, skips errored replies, rejects implausible ratios", () => {
    const u = msg("user", "a".repeat(350)); // 104 tokens
    const ok = msg("assistant", "y", { meta: { model: "m", tokensIn: 208 } });
    const err = msg("assistant", "", { meta: { error: "boom" } });
    expect(calibrationRatio([u, ok, err], "m", 0)).toBe(2);
    const cached = msg("assistant", "y", { meta: { model: "m", tokensIn: 10 } }); // excluded cached tokens
    expect(calibrationRatio([u, cached], "m", 0)).toBeUndefined();
    const dropped = msg("assistant", "y", { meta: { model: "m", tokensIn: 208, contextDropped: 4 } });
    expect(calibrationRatio([u, dropped], "m", 0)).toBeUndefined();
  });
});

describe("measureContext", () => {
  test("breaks usage down into system, tools, history, attachments and draft", () => {
    const history = [
      msg("user", [
        { type: "text", text: "a".repeat(35) },
        { type: "image", mime: "image/png", data: "x" },
      ]),
    ];
    const u = measureContext({
      numCtx: 8192,
      system: "b".repeat(70),
      tools: [{ name: "t", description: "d", parameters: {} }],
      history,
      modelId: "m",
      draftText: "c".repeat(7),
      draftParts: [{ type: "file", name: "f", mime: "text/plain", text: "x", size: 1 }],
    });
    expect(u.budget).toBe(6144);
    expect(u.reserved).toBe(2048);
    expect(u.system).toBe(MESSAGE_OVERHEAD + 20);
    expect(u.tools).toBeGreaterThan(10);
    expect(u.history).toBe(MESSAGE_OVERHEAD + 10);
    expect(u.attachments).toBe(IMAGE_TOKENS + estimateTokens('<file name="f">\nx\n</file>'));
    expect(u.draft).toBe(MESSAGE_OVERHEAD + 2);
    expect(u.used).toBe(u.system + u.tools + u.history + u.attachments + u.draft);
    expect(u.fraction).toBeCloseTo(u.used / 6144);
    expect(u.accuracy).toBe("estimate");
  });

  test("calibrated and exact counts", () => {
    const h = [msg("user", "a".repeat(350)), msg("assistant", "b".repeat(350), { meta: { model: "m", tokensIn: 400, promptEstimate: 200 } })];
    const cal = measureContext({ numCtx: 4096, history: h, modelId: "m" });
    expect(cal.accuracy).toBe("calibrated");
    expect(cal.history).toBe(2 * Math.round(estimateMessageTokens(h[0]) * 2));
    const exact = measureContext({ numCtx: 4096, history: h, modelId: "m", exact: () => 7 });
    expect(exact.accuracy).toBe("exact");
    expect(exact.history).toBe(14);
  });
});

describe("knowledge in the meter", () => {
  test("expected excerpt tokens: last reply's amount, capped; the cap when unknown", () => {
    const reply = (t?: number): Message => ({ ...msg("assistant", [{ type: "text", text: "r" }]), meta: t ? { retrievedTokens: t } : undefined });
    expect(expectedKnowledgeTokens([], 1000, 0.3)).toBe(300);
    expect(expectedKnowledgeTokens([reply(120), reply()], 1000, 0.3)).toBe(120);
    expect(expectedKnowledgeTokens([reply(900)], 1000, 0.3)).toBe(300);
  });

  test("measureContext adds the knowledge slice to the total", () => {
    const base = measureContext({ numCtx: 8192, history: [], modelId: "m", draftText: "hello" });
    expect(base.knowledge).toBeUndefined();
    const withKb = measureContext({ numCtx: 8192, history: [], modelId: "m", draftText: "hello", knowledge: 500 });
    expect(withKb.knowledge).toBe(500);
    expect(withKb.used).toBe(base.used + 500);
  });
});
