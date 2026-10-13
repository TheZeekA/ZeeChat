// Per-turn memory of the lookups a model has already made, so it can't spend its tool rounds repeating
// a search it already has the answer to. Simple, explainable rules only (no model judges similarity).

import { sortKeysDeep } from "./prompt";
import { toolCallsOf, toolResultsOf } from "./providers/common";
import type { Message } from "./types";

/** Built-in tools that only read: a repeat can be answered from the earlier result instead of running again. */
export const READ_ONLY_LOOKUPS: ReadonlySet<string> = new Set(["web_search", "fetch_url"]);

/** Extra runs of an identical lookup that failed (transient errors) per turn. */
export const MAX_LOOKUP_RETRIES = 1;

/** Stable identity of a call: tool name + arguments as JSON with object keys sorted. */
export const callKey = (name: string, args: Record<string, unknown> | undefined) => `${name} ${JSON.stringify(sortKeysDeep(args ?? {}))}`;

/** A lookup that found nothing (a repeat would find nothing again; a broader one may find something). */
export const isEmptyResult = (content: string) => !content.trim() || /^No results found\b/.test(content);

/**
 * Words that don't change what a search is about (articles, question words, "documentation", "api"…).
 * A query whose remaining words all appeared in an earlier, answered query adds nothing new.
 */
const FILLER = new Set(
  (
    "a an the and or of for in on to with by from at is are be what how which where when why can do does " +
    "use using get api docs doc documentation official reference guide tutorial example examples info information " +
    "details page site website latest"
  ).split(" "),
);

/** The words of a search query that carry meaning: lowercased, split on punctuation, filler removed. */
export function queryTerms(query: string): Set<string> {
  return new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t && !FILLER.has(t)),
  );
}

export type RepeatDecision =
  /** Run it (`retry`: an identical earlier run failed). */
  | { kind: "run"; retry?: boolean }
  /** The identical lookup already ran this turn: answer with its result. */
  | { kind: "repeat"; content: string; isError: boolean }
  /** A search whose meaningful words were all in this earlier, answered search. */
  | { kind: "similar"; earlier: string };

interface Done {
  content: string;
  isError: boolean;
  attempts: number;
}

export function createRepeatGuard() {
  const done = new Map<string, Done>();
  /** Searches of this turn that returned results. */
  const answered: Array<{ query: string; terms: Set<string> }> = [];

  return {
    check(name: string, args: Record<string, unknown>): RepeatDecision {
      if (!READ_ONLY_LOOKUPS.has(name)) return { kind: "run" };
      const prev = done.get(callKey(name, args));
      if (prev) {
        if (prev.isError && prev.attempts <= MAX_LOOKUP_RETRIES) return { kind: "run", retry: true };
        return { kind: "repeat", content: prev.content, isError: prev.isError };
      }
      if (name === "web_search" && typeof args.query === "string") {
        const terms = queryTerms(args.query);
        if (terms.size) {
          const earlier = answered.find((s) => [...terms].every((t) => s.terms.has(t)));
          if (earlier) return { kind: "similar", earlier: earlier.query };
        }
      }
      return { kind: "run" };
    },

    record(name: string, args: Record<string, unknown>, result: { content: string; isError: boolean }) {
      if (!READ_ONLY_LOOKUPS.has(name)) return;
      const key = callKey(name, args);
      done.set(key, { ...result, attempts: (done.get(key)?.attempts ?? 0) + 1 });
      if (name === "web_search" && typeof args.query === "string" && !result.isError && !isEmptyResult(result.content)) {
        answered.push({ query: args.query, terms: queryTerms(args.query) });
      }
    },
  };
}

/** Tool result for a repeated identical lookup (the earlier result follows). */
export const repeatNotice = (name: string, content: string) =>
  `You already made this exact ${name} call in this turn, so it was not run again; its earlier result follows. ` +
  "Don't repeat lookups: answer with the information you have, or make a substantively different one.\n\n" +
  content;

/** Tool result for a search equivalent to an earlier one. */
export const similarNotice = (earlier: string) =>
  `Not run: this search adds nothing to your earlier search "${earlier}", whose results are above. ` +
  "Don't repeat lookups: answer with the information you have, or search for something substantively different " +
  "(a new source, place, date or detail).";

/** Internal instruction for the final, tools-disabled request of a turn (never persisted). */
export const FINALIZE_INSTRUCTION =
  "Tool use has ended for this request. Answer the user's original question using the information already available. " +
  "Do not request more tools. State any important uncertainty or missing information. If the task cannot be completed, " +
  "provide the best supported partial answer and explain what is missing.";

export type FinalizeReason = "budget" | "repetition";

/** What the user sees above a reply that was finished without further tools. */
export const finalizeNotice = (reason: FinalizeReason) =>
  reason === "budget"
    ? "Search limit reached; finished with the information collected."
    : "The model kept repeating the same lookups; finished with the information collected.";

/** One tool-loop event, for logs: shapes, decisions, sizes and timings only (no tool results, no keys). */
export interface ToolLoopDiagnostic {
  /** The assistant message the turn writes. */
  turnId: string;
  model: string;
  /** Inference round (the finalization request is the round after the last tool round). */
  round: number;
  event: "request" | "tool" | "finalize" | "finalize_result";
  /** request: roles in order, with call / result ids, e.g. `user, assistant[call a], tool[a]`. */
  shape?: string;
  /** request: protocol problems in the history (unanswered or duplicated call ids). */
  problems?: string[];
  toolsDisabled?: true;
  tool?: string;
  callId?: string;
  decision?: string;
  status?: "ok" | "error" | "empty" | "skipped";
  resultChars?: number;
  truncated?: true;
  ms?: number;
  reason?: FinalizeReason;
  outcome?: "answer" | "no_answer" | "error" | "aborted";
  /** Tool calls the model sent during finalization (never run). */
  ignoredCalls?: number;
}

/** The roles of a request's messages with their tool-call and result ids (diagnostics). */
export function historyShape(messages: Message[]): string {
  return messages
    .map((m) => {
      if (m.role === "assistant") {
        const ids = toolCallsOf(m).map((c) => c.id);
        return ids.length ? `assistant[call ${ids.join(" ")}]` : "assistant";
      }
      if (m.role === "tool") return `tool[${toolResultsOf(m).map((r) => r.toolCallId).join(" ")}]`;
      return m.role;
    })
    .join(", ");
}

/**
 * Checks the tool protocol of a request's history: every call id declared once, and answered by exactly one
 * result in the tool messages directly after its assistant message. Empty = valid.
 */
export function toolPairProblems(messages: Message[]): string[] {
  const problems: string[] = [];
  const declared = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const ids = toolCallsOf(m).map((c) => c.id);
    if (!ids.length) continue;
    const answered = new Map<string, number>();
    for (let j = i + 1; j < messages.length && messages[j].role === "tool"; j++) {
      for (const r of toolResultsOf(messages[j])) answered.set(r.toolCallId, (answered.get(r.toolCallId) ?? 0) + 1);
    }
    for (const id of ids) {
      if (declared.has(id)) problems.push(`call ${id} declared again`);
      declared.add(id);
      const n = answered.get(id) ?? 0;
      if (n !== 1) problems.push(n ? `call ${id} has ${n} results` : `call ${id} has no result`);
    }
  }
  return problems;
}
