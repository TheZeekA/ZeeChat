// Compaction helpers (settings `compaction`): which part of a conversation is summarised and how
// much room is left free. Pure; AgentSession does the summarising.

import { estimateMessageTokens } from "../../../src/engine/context";
import type { Message } from "../../../src/engine/types";

/** Defaults of `compaction.keep_tokens` and `compaction.buffer`. */
export const DEFAULT_KEEP_TOKENS = 15000;
export const DEFAULT_BUFFER = "15%";

/**
 * Splits `messages` into the part to summarise (`older`) and the part kept word for word (`kept`).
 * `kept` is the shortest tail of whole turns (each starting at a user message) that holds at least
 * `keepTokens`, and is always at least the last turn; a turn is never cut in half, so a tool call
 * keeps its result. Messages before the first user message count as part of the first turn.
 */
export function splitForCompaction(messages: Message[], keepTokens: number): { older: Message[]; kept: Message[] } {
  const starts: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "user") starts.push(i);
  });
  if (!starts.length) return { older: [], kept: messages };
  let at = starts[starts.length - 1];
  let size = messages.slice(at).reduce((n, m) => n + estimateMessageTokens(m), 0);
  for (let k = starts.length - 2; k >= 0 && size < keepTokens; k--) {
    const from = starts[k];
    size += messages.slice(from, at).reduce((n, m) => n + estimateMessageTokens(m), 0);
    at = from;
  }
  // Anything before the first user message belongs to the first turn: it is only "older" when a
  // turn after it is kept.
  if (at === starts[0]) at = 0;
  return { older: messages.slice(0, at), kept: messages.slice(at) };
}

/** `"15%"` is 15 % of the window; a number is tokens; unset or unreadable: 15 %. */
export function bufferTokens(buffer: number | string | undefined, limit: number): number {
  const value = buffer ?? DEFAULT_BUFFER;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
  const m = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(value);
  const pct = m ? Number(m[1]) : 15;
  return Math.round((limit * pct) / 100);
}
