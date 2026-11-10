// Context-window accounting: token estimates, budget math, the overflow trimming the runner applies
// before every request and the breakdown behind the composer's context meter. Everything here is pure;
// exact counts (llama.cpp /tokenize) come in through a TokenCounter built by tokenize.ts.

import { fileAsText, textOf, toolCallsOf, toolResultsOf } from "./providers/common";
import type { ContextSummary, Conversation, Message, OverflowPolicy, Part, Settings, ToolDefinition } from "./types";

/** Rough characters per token for English prose and code across today's tokenizers. */
export const CHARS_PER_TOKEN = 3.5;
/** What an attached image costs, roughly (varies by model: 256 to ~1,500). */
export const IMAGE_TOKENS = 768;
/** Chat-template overhead per message (role markers, separators). */
export const MESSAGE_OVERHEAD = 4;
/** Overflow evicts at least this share of the budget at a time so the kept prefix stays cache-stable. */
export const DEFAULT_CHUNK_FRACTION = 0.25;
/** Upper bound for the `summarize` policy's summary (also its reserved room in the prompt). */
export const MAX_SUMMARY_TOKENS = 1024;

export type TokenCounter = (m: Message) => number;

export const estimateTokens = (text: string | undefined) => (text ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0);

/**
 * A message's text as the provider adapters send it: text, inlined files, tool calls and tool results.
 * Reasoning parts are deliberately absent: prior thinking is never re-sent.
 */
export function promptTextOf(m: Message): string {
  const chunks = [textOf(m)];
  for (const c of toolCallsOf(m)) chunks.push(`${c.name} ${JSON.stringify(c.args ?? {})}`);
  for (const r of toolResultsOf(m)) chunks.push(r.content);
  return chunks.filter(Boolean).join("\n\n");
}

export const imageCount = (m: Pick<Message, "parts">) => m.parts.reduce((n, p) => n + (p.type === "image" ? 1 : 0), 0);

export const estimateMessageTokens: TokenCounter = (m) => MESSAGE_OVERHEAD + estimateTokens(promptTextOf(m)) + imageCount(m) * IMAGE_TOKENS;

/** Files and images among `parts` (the meter shows them as their own slice). */
export function attachmentTokens(parts: Part[]): number {
  let n = 0;
  for (const p of parts) {
    if (p.type === "image") n += IMAGE_TOKENS;
    else if (p.type === "file") n += estimateTokens(fileAsText(p));
  }
  return n;
}

export const estimateSystemTokens = (system: string | undefined) => (system ? MESSAGE_OVERHEAD + estimateTokens(system) : 0);

export function estimateToolTokens(tools: ToolDefinition[] | undefined): number {
  if (!tools?.length) return 0;
  return estimateTokens(JSON.stringify(tools)) + 10 * tools.length;
}

/** Room kept free for the reply: maxTokens, else min(2048, 25% of the window). */
export function reservedOutput(numCtx: number, maxTokens?: number): number {
  if (maxTokens && maxTokens > 0) return Math.min(Math.round(maxTokens), numCtx);
  return Math.min(2048, Math.floor(numCtx * 0.25));
}

/** Tokens available to the prompt (system + tools + history). */
export const contextBudget = (numCtx: number, maxTokens?: number) => Math.max(0, numCtx - reservedOutput(numCtx, maxTokens));

/** Room the `summarize` policy sets aside for its summary. */
export const summaryAllowance = (budget: number) => Math.max(64, Math.min(MAX_SUMMARY_TOKENS, Math.round(budget * 0.1)));

export function overflowPolicyFor(conv: Pick<Conversation, "params"> | undefined, settings: Settings): OverflowPolicy {
  return conv?.params?.overflow ?? settings.generation.overflow ?? "truncate";
}

// ---- calibration (servers that report prompt usage, e.g. Ollama's prompt_eval_count) ----------

const MIN_RATIO = 0.6;
const MAX_RATIO = 2.5;

/**
 * real/estimated token ratio taken from the latest reply: its `tokensIn` is the exact size of the prompt
 * that produced it. Prefers the estimate the runner stored with it (`promptEstimate`); otherwise
 * re-estimates the prefix, which is only valid when nothing was dropped. Quantised to 0.05 so the
 * overflow boundaries do not jitter from turn to turn. Undefined when there is nothing trustworthy
 * (other model, error, or an implausible ratio such as a count that excluded cached tokens).
 */
export function calibrationRatio(history: Message[], modelId: string, fixed: number): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant" || m.meta?.error) continue;
    const meta = m.meta;
    if (!meta?.tokensIn || (meta.model && meta.model !== modelId)) return undefined;
    let est = meta.promptEstimate;
    if (!est) {
      if (meta.contextDropped) return undefined;
      est = fixed;
      for (let j = 0; j < i; j++) est += estimateMessageTokens(history[j]);
      // Tool loops: the last round's prompt also held this reply's tool calls and their results.
      if (toolCallsOf(m).length) {
        est += estimateMessageTokens(m);
        for (let j = i + 1; j < history.length && history[j].role === "tool"; j++) est += estimateMessageTokens(history[j]);
      }
    }
    if (est <= 0) return undefined;
    const ratio = meta.tokensIn / est;
    if (ratio < MIN_RATIO || ratio > MAX_RATIO) return undefined;
    return Math.round(ratio * 20) / 20;
  }
  return undefined;
}

/** Estimates scaled by a calibration ratio (1 = plain estimates). */
export const scaledCounter = (ratio = 1): TokenCounter =>
  ratio === 1 ? estimateMessageTokens : (m) => Math.round(estimateMessageTokens(m) * ratio);

// ---- overflow trimming ----------------------------------------------------------

export interface FitOptions {
  /** Tokens available to the prompt (contextBudget()). */
  budget: number;
  /** Tokens that are always sent: system prompt (+ summary) and tool definitions. */
  fixed: number;
  count?: TokenCounter;
  /** Minimum share of the budget evicted at once (default 25%). */
  chunkFraction?: number;
}

export interface FitResult {
  /** History to send, in order. */
  messages: Message[];
  /** Messages left out, in order. */
  dropped: Message[];
  /** fixed + every message, before eviction. */
  total: number;
  /** fixed + kept messages. */
  tokens: number;
  /** False when even the protected messages (pinned, latest turn) exceed the budget. */
  fits: boolean;
}

const isProtected = (m: Message) => m.role === "system" || !!m.meta?.pinned;

/**
 * Fits a history into the budget by dropping the oldest turns. Never drops the latest user turn
 * (the last user message and everything after it), pinned messages or system messages, and keeps an
 * assistant's tool calls together with their tool results (a pinned half keeps the whole pair).
 * Eviction is quantised: the amount dropped is rounded up to a multiple of `chunkFraction × budget`,
 * so the same oldest turns stay dropped over the next few turns and the kept prefix (and the
 * server's prompt cache) is stable instead of shifting by one turn per request.
 */
export function fitToContext(history: Message[], opts: FitOptions): FitResult {
  const count = opts.count ?? estimateMessageTokens;
  const sizes = history.map((m) => count(m));
  const total = opts.fixed + sizes.reduce((a, b) => a + b, 0);
  if (total <= opts.budget || history.length === 0) {
    return { messages: history, dropped: [], total, tokens: total, fits: total <= opts.budget };
  }

  let tail = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "user") {
      tail = i;
      break;
    }
  }
  if (tail === -1) tail = history.length - 1;

  // Units: an assistant with tool calls + the tool messages answering it, otherwise single messages.
  // Turns: a user unit followed by everything up to the next user message.
  type Unit = { idx: number[]; size: number; keep: boolean };
  const turns: Unit[][] = [];
  for (let i = 0; i < tail; i++) {
    const m = history[i];
    const turn = turns[turns.length - 1];
    const prev = turn?.[turn.length - 1];
    if (m.role === "tool" && prev && history[prev.idx[0]].role === "assistant" && toolCallsOf(history[prev.idx[0]]).length) {
      prev.idx.push(i);
      prev.size += sizes[i];
      prev.keep ||= isProtected(m);
      continue;
    }
    const unit: Unit = { idx: [i], size: sizes[i], keep: isProtected(m) };
    if (m.role === "user" || !turn) turns.push([unit]);
    else turn.push(unit);
  }

  const chunk = Math.max(1, Math.round(opts.budget * (opts.chunkFraction ?? DEFAULT_CHUNK_FRACTION)));
  const target = Math.ceil((total - opts.budget) / chunk) * chunk;
  const drop = new Set<number>();
  let removed = 0;
  for (const turn of turns) {
    if (removed >= target) break;
    for (const u of turn) {
      if (u.keep) continue;
      for (const i of u.idx) drop.add(i);
      removed += u.size;
    }
  }

  const messages: Message[] = [];
  const dropped: Message[] = [];
  history.forEach((m, i) => (drop.has(i) ? dropped : messages).push(m));
  const tokens = total - removed;
  return { messages, dropped, total, tokens, fits: tokens <= opts.budget };
}

// ---- in-turn pruning (agent turns) --------------------------------------------------

/** What a pruned tool result says instead of its output. */
export const PRUNED_TOOL_RESULT = "[output removed to save space; call the tool again if needed]";

/**
 * Provider errors that mean the prompt was too long for the model's context window ("context size":
 * llama.cpp server; "maximum number of tokens": Gemini).
 */
export const CONTEXT_OVERFLOW_RE =
  /context length|context window|maximum context|too many tokens|prompt is too long|reduce the length|input is too long|context size|maximum number of tokens/i;

const isPrunedResult = (m: Message) => toolResultsOf(m).every((r) => r.content === PRUNED_TOOL_RESULT);

/**
 * Indexes of the current turn's tool messages (after the last user message; the whole history when there
 * is none) that still hold output, oldest first.
 */
function unprunedTurnToolResults(history: Message[]): number[] {
  let start = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "user") {
      start = i + 1;
      break;
    }
  }
  const out: number[] = [];
  for (let i = start; i < history.length; i++) {
    const m = history[i];
    if (m.role === "tool" && toolResultsOf(m).length && !isPrunedResult(m)) out.push(i);
  }
  return out;
}

/** A copy of a tool message whose every result reads PRUNED_TOOL_RESULT (ids, names and order kept). */
const prunedCopy = (m: Message): Message => ({
  ...m,
  parts: m.parts.map((p) => (p.type === "tool_result" ? { ...p, content: PRUNED_TOOL_RESULT } : p)),
});

/**
 * Fits the current turn into the budget by pruning its tool output: the tool messages after the last user
 * message, oldest first, get their results replaced with PRUNED_TOOL_RESULT until the total fits. Nothing
 * is removed (every tool call keeps its result), earlier turns are untouched and the input is not mutated.
 * `pruned` counts tool messages pruned by this call; `fits` is false when pruning all of them is not enough.
 */
export function pruneTurnToolResults(
  history: Message[],
  opts: { budget: number; fixed: number; count?: TokenCounter },
): { messages: Message[]; pruned: number; fits: boolean } {
  const count = opts.count ?? estimateMessageTokens;
  let total = opts.fixed + history.reduce((n, m) => n + count(m), 0);
  if (total <= opts.budget) return { messages: history, pruned: 0, fits: true };
  const messages = history.slice();
  let pruned = 0;
  for (const i of unprunedTurnToolResults(history)) {
    if (total <= opts.budget) break;
    const copy = prunedCopy(history[i]);
    total += count(copy) - count(history[i]);
    messages[i] = copy;
    pruned++;
  }
  return { messages: pruned ? messages : history, pruned, fits: total <= opts.budget };
}

/**
 * After a provider rejected a request as too long: prunes the older half of the current turn's tool
 * messages that still hold output (ceil(n / 2) of them, oldest first). Same guarantees as pruneTurnToolResults.
 */
export function pruneOlderTurnToolResults(history: Message[]): { messages: Message[]; pruned: number } {
  const idx = unprunedTurnToolResults(history);
  if (!idx.length) return { messages: history, pruned: 0 };
  const messages = history.slice();
  const pruned = Math.ceil(idx.length / 2);
  for (const i of idx.slice(0, pruned)) messages[i] = prunedCopy(history[i]);
  return { messages, pruned };
}

/** User/assistant messages among `dropped` (what the "left out" notice counts). */
export const countDroppedTurns = (dropped: Message[]) => dropped.filter((m) => m.role === "user" || m.role === "assistant").length;

export function droppedNotice(n: number, summarized: boolean): string {
  const what = `${n} earlier message${n === 1 ? " was" : "s were"}`;
  return `${what} ${summarized ? "summarized" : "left out"} to fit the context window.`;
}

// ---- summarize policy -------------------------------------------------------------

export type SummaryPlan =
  | { kind: "none" }
  | { kind: "reuse"; summary: ContextSummary }
  /** Summarise `messages`, folding in `previous` (an older summary of the messages before them). */
  | { kind: "summarize"; messages: Message[]; previous?: string };

/**
 * Decides how to cover the dropped messages: the stored summary is reused while it covers exactly the
 * dropped set (it does across turns, thanks to chunked eviction), extended when more messages overflowed
 * after it, and rebuilt from scratch when it no longer matches (history edited, budget grew).
 */
export function planSummary(dropped: Message[], stored: ContextSummary | undefined): SummaryPlan {
  if (!dropped.length) return { kind: "none" };
  const lastId = dropped[dropped.length - 1].id;
  if (stored?.throughId === lastId) return { kind: "reuse", summary: stored };
  const at = stored ? dropped.findIndex((m) => m.id === stored.throughId) : -1;
  if (stored && at >= 0) return { kind: "summarize", messages: dropped.slice(at + 1), previous: stored.text };
  return { kind: "summarize", messages: dropped };
}

/** The system prompt with the conversation summary appended (one system message keeps templates happy). */
export function withSummary(system: string | undefined, summary: string): string {
  const block =
    "Summary of the earlier part of this conversation (older messages were left out to fit the context window):\n" +
    `<conversation_summary>\n${summary.trim()}\n</conversation_summary>`;
  return system ? `${system}\n\n${block}` : block;
}

// ---- meter ------------------------------------------------------------------------

export type CountAccuracy = "exact" | "calibrated" | "estimate";

export interface ContextUsage {
  numCtx: number;
  reserved: number;
  budget: number;
  system: number;
  tools: number;
  /** Text of earlier messages (attachments excluded). */
  history: number;
  /** Files and images, in history and in the composer. */
  attachments: number;
  /** The composer's text. */
  draft: number;
  /** Knowledge-base excerpts expected with the next message (chats with attached KBs). */
  knowledge?: number;
  /** system + tools + history + attachments + draft + knowledge. */
  used: number;
  /** used / budget (may exceed 1). */
  fraction: number;
  accuracy: CountAccuracy;
}

export interface MeasureInput {
  numCtx: number;
  maxTokens?: number;
  system?: string;
  tools?: ToolDefinition[];
  history: Message[];
  modelId: string;
  draftText?: string;
  draftParts?: Part[];
  /** Exact per-message counts (llama.cpp); otherwise estimates, calibrated from usage when possible. */
  exact?: TokenCounter;
  /** Tokens expected for retrieved knowledge-base excerpts (see expectedKnowledgeTokens). */
  knowledge?: number;
}

/**
 * What retrieved excerpts will likely cost next turn: the last reply's amount, else the cap
 * (`share` of the budget), never more than the cap.
 */
export function expectedKnowledgeTokens(history: Message[], budget: number, share: number): number {
  const cap = Math.floor(budget * share);
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i].meta?.retrievedTokens;
    if (history[i].role === "assistant" && t) return Math.min(t, cap);
  }
  return cap;
}

export function measureContext(input: MeasureInput): ContextUsage {
  const reserved = reservedOutput(input.numCtx, input.maxTokens);
  const budget = contextBudget(input.numCtx, input.maxTokens);
  const system = estimateSystemTokens(input.system);
  const tools = estimateToolTokens(input.tools);
  let accuracy: CountAccuracy = input.exact ? "exact" : "estimate";
  let count = input.exact;
  if (!count) {
    const ratio = calibrationRatio(input.history, input.modelId, system + tools);
    if (ratio !== undefined) accuracy = "calibrated";
    count = scaledCounter(ratio);
  }
  let messages = 0;
  let attachments = 0;
  for (const m of input.history) {
    messages += count(m);
    attachments += attachmentTokens(m.parts);
  }
  const history = Math.max(0, messages - attachments);
  const text = input.draftText?.trim() ?? "";
  const draft = text ? MESSAGE_OVERHEAD + estimateTokens(text) : 0;
  attachments += attachmentTokens(input.draftParts ?? []);
  const knowledge = input.knowledge ?? 0;
  const used = system + tools + history + attachments + draft + knowledge;
  return {
    numCtx: input.numCtx,
    reserved,
    budget,
    system,
    tools,
    history,
    attachments,
    draft,
    ...(knowledge ? { knowledge } : {}),
    used,
    fraction: budget > 0 ? used / budget : 1,
    accuracy,
  };
}
