// Token log-probabilities ("Show token confidence"): request support per provider, parsing the two wire
// formats (Ollama `logprobs[]`, Chat Completions `choices[0].logprobs.content[]`), aligning tokens with the
// streamed text, the per-message cap, and the figures the token viewer shows.

import type { Part, ProviderConfig, TokenProb } from "./types";

/** Tokens kept per message (then collection stops and the part is marked `tokensTruncated`). */
export const MAX_TOKENS_PER_MESSAGE = 8000;
/** Alternatives requested per token. */
export const TOP_LOGPROBS = 5;

/** Ollama and OpenAI-compatible servers return logprobs; Anthropic and Gemini don't. */
export const supportsLogprobs = (cfg: Pick<ProviderConfig, "kind">) => cfg.kind === "ollama" || cfg.kind === "openai";

// ---- per-provider "unsupported" cache --------------------------------------------------

/** Provider+model pairs whose server rejected the logprobs fields (this session). */
const rejected = new Set<string>();
export const logprobsRejected = (providerId: string, model: string) => rejected.has(`${providerId}::${model}`);
export const markLogprobsRejected = (providerId: string, model: string) => void rejected.add(`${providerId}::${model}`);
/** Test hook. */
export const __resetLogprobs = () => rejected.clear();

export const LOGPROBS_NOTICE = "Token confidence isn't available: this server doesn't return token probabilities.";

/** A 400 that names the logprobs fields: retry without them. */
export const isLogprobsRejection = (status: number | undefined, body: string | undefined) =>
  status === 400 && /logprob/i.test(body ?? "");

/** The request body without the logprobs fields. */
export function withoutLogprobs(body: Record<string, unknown>): Record<string, unknown> {
  const { logprobs: _l, top_logprobs: _t, ...rest } = body;
  return rest;
}

// ---- parsing ---------------------------------------------------------------------------

/** One entry as both wire formats send it (`bytes` = the token's UTF-8 bytes, when reported). */
export interface RawLogprob {
  token?: string;
  logprob?: number;
  bytes?: number[] | null;
  top_logprobs?: Array<{ token?: string; logprob?: number }> | null;
}

/** Rounded to keep the stored JSON small; -Infinity (impossible tokens) can't be stored as JSON. */
const roundLp = (v: unknown): number => {
  if (typeof v !== "number" || Number.isNaN(v)) return -100;
  return Math.max(-100, Math.round(v * 10000) / 10000);
};

/**
 * Turns raw entries into TokenProbs. Token text comes from `bytes` when every entry has them (decoded as one
 * UTF-8 stream, so a character split across tokens lands on the token that completes it and the texts
 * concatenate to exactly the streamed text); otherwise from `token`. Keep one decoder per response.
 */
export function createTokenDecoder() {
  const decoder = new TextDecoder("utf-8");
  return (items: RawLogprob[] | null | undefined): TokenProb[] => {
    const out: TokenProb[] = [];
    for (const item of items ?? []) {
      if (!item || typeof item !== "object") continue;
      const bytes = Array.isArray(item.bytes) && item.bytes.every((b) => typeof b === "number") ? item.bytes : undefined;
      const t = bytes ? decoder.decode(new Uint8Array(bytes), { stream: true }) : typeof item.token === "string" ? item.token : "";
      const tok: TokenProb = { t, lp: roundLp(item.logprob) };
      const top = (item.top_logprobs ?? [])
        .filter((a) => a && typeof a.token === "string")
        .map((a) => ({ t: a.token as string, lp: roundLp(a.logprob) }));
      if (top.length) tok.top = top.slice(0, TOP_LOGPROBS);
      out.push(tok);
    }
    return out;
  };
}

/** Concatenated text of tokens. */
export const tokensText = (tokens: TokenProb[]) => tokens.map((t) => t.t).join("");

/**
 * The tokens of a chunk that spell `text` (the chunk's answer content). When a server reports reasoning and
 * answer tokens together, the answer comes last, so the matching suffix is kept. Undefined = can't align.
 */
export function alignTokens(tokens: TokenProb[], text: string): TokenProb[] | undefined {
  if (!text || !tokens.length) return undefined;
  let acc = "";
  for (let i = tokens.length - 1; i >= 0; i--) {
    acc = tokens[i].t + acc;
    if (acc.length >= text.length) return acc === text ? tokens.slice(i) : undefined;
    if (!text.endsWith(acc)) return undefined;
  }
  return undefined;
}

// ---- accumulation (runner) ---------------------------------------------------------------

type TextPart = Extract<Part, { type: "text" }>;

/** Characters a think splitter may still be holding back at the end of a chunk (`</think` = 7). */
const MAX_HELD_BACK = 8;

/**
 * Where a part's first batch of tokens starts in its text. Leading tokens that didn't make it into the text
 * (a `</think>` tag, reasoning) are dropped, and the end may still be held back by the think splitter.
 */
function anchor(text: string, batch: TokenProb[]): { start: number; tokens: TokenProb[] } | undefined {
  for (let k = 0; k < batch.length; k++) {
    const rest = tokensText(batch.slice(k));
    for (let h = 0; h <= Math.min(MAX_HELD_BACK, rest.length - 1); h++) {
      const covered = rest.slice(0, rest.length - h);
      if (text.endsWith(covered)) return { start: text.length - covered.length, tokens: batch.slice(k) };
    }
  }
  return undefined;
}

/** Tokens stored on all text parts of a message. */
export const countTokens = (parts: Part[]) => parts.reduce((n, p) => n + (p.type === "text" ? (p.tokens?.length ?? 0) : 0), 0);

/**
 * Adds a batch of tokens to the text part they were streamed into (its text already includes them).
 * `stored` = tokens already kept for the whole message; returns how many were added. At the cap the part
 * is marked truncated and collection stops.
 */
export function appendTokens(part: TextPart, batch: TokenProb[], stored: number): number {
  if (!batch.length || part.tokensTruncated) return 0;
  const room = MAX_TOKENS_PER_MESSAGE - stored;
  if (room <= 0) {
    if (part.tokens?.length) part.tokensTruncated = true;
    return 0;
  }
  let add = batch;
  if (!part.tokens) {
    const a = anchor(part.text, batch);
    if (!a) return 0;
    add = a.tokens;
    if (a.start > 0) part.tokensStart = a.start;
    part.tokens = [];
  }
  if (add.length > room) {
    add = add.slice(0, room);
    part.tokensTruncated = true;
  }
  part.tokens.push(...add);
  return add.length;
}

/**
 * Checks that the tokens spell the part's text from `tokensStart`; keeps the longest matching run and marks
 * the part truncated when the tokens stop short of the end. Parts left without tokens lose the fields.
 */
export function finalizeTokens(part: TextPart): void {
  if (!part.tokens) {
    delete part.tokensStart;
    delete part.tokensTruncated;
    return;
  }
  const start = part.tokensStart ?? 0;
  let pos = start;
  let n = 0;
  for (; n < part.tokens.length; n++) {
    const t = part.tokens[n].t;
    if (!part.text.startsWith(t, pos)) break;
    pos += t.length;
  }
  if (n < part.tokens.length) part.tokens = part.tokens.slice(0, n);
  if (!part.tokens.length) {
    delete part.tokens;
    delete part.tokensStart;
    delete part.tokensTruncated;
    return;
  }
  if (pos < part.text.length) part.tokensTruncated = true;
}

// ---- viewer figures ------------------------------------------------------------------------

export const prob = (lp: number) => Math.exp(lp);

export interface ConfidenceStats {
  count: number;
  /** Mean token probability (0..1). */
  average: number;
  minimum: number;
  /** Tokens below 50%. */
  low: number;
}

export function confidenceStats(tokens: TokenProb[]): ConfidenceStats {
  if (!tokens.length) return { count: 0, average: 0, minimum: 0, low: 0 };
  let sum = 0;
  let min = 1;
  let low = 0;
  for (const t of tokens) {
    const p = prob(t.lp);
    sum += p;
    if (p < min) min = p;
    if (p < 0.5) low++;
  }
  return { count: tokens.length, average: sum / tokens.length, minimum: min, low };
}

/** "87%", "<1%", "100%". */
export function formatPercent(p: number): string {
  const v = p * 100;
  if (v > 0 && v < 1) return "<1%";
  if (v >= 99.5 && v < 100) return "99%";
  return `${Math.round(v)}%`;
}
