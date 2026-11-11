import { describe, expect, it } from "vitest";
import type { Message } from "../../../src/engine/types";
import { bufferTokens, splitForCompaction } from "./compact";

const msg = (id: string, role: Message["role"], chars = 350): Message => ({
  id,
  conversationId: "c",
  role,
  createdAt: 1,
  parts: [{ type: "text", text: "x".repeat(chars) }],
});

/** Turns of user + assistant (+ tool) messages, ~104 tokens each message. */
const history = (): Message[] => [
  msg("u1", "user"), msg("a1", "assistant"),
  msg("u2", "user"), msg("a2", "assistant"), msg("t2", "tool"),
  msg("u3", "user"), msg("a3", "assistant"),
];

describe("splitForCompaction", () => {
  it("keeps whole turns, starting at a user message", () => {
    const r = splitForCompaction(history(), 300);
    expect(r.kept.map((m) => m.id)).toEqual(["u2", "a2", "t2", "u3", "a3"]);
    expect(r.older.map((m) => m.id)).toEqual(["u1", "a1"]);
  });
  it("always keeps the last turn", () => {
    const r = splitForCompaction(history(), 0);
    expect(r.kept.map((m) => m.id)).toEqual(["u3", "a3"]);
    expect(r.older).toHaveLength(5);
  });
  it("has nothing older when the whole conversation is within keep_tokens", () => {
    const r = splitForCompaction(history(), 100000);
    expect(r.older).toEqual([]);
    expect(r.kept).toHaveLength(7);
  });
  it("copes with no user message", () => {
    const r = splitForCompaction([msg("a", "assistant")], 0);
    expect(r.older).toEqual([]);
    expect(r.kept).toHaveLength(1);
  });
});

describe("bufferTokens", () => {
  it("reads a percentage of the window", () => expect(bufferTokens("15%", 200000)).toBe(30000));
  it("reads a number as tokens", () => expect(bufferTokens(5000, 200000)).toBe(5000));
  it("defaults to 15%", () => expect(bufferTokens(undefined, 1000)).toBe(150));
  it("falls back to 15% for unreadable text", () => expect(bufferTokens("lots", 1000)).toBe(150));
});
