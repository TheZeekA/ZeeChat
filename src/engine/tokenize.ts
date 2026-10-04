// Exact token counts from llama.cpp's `POST {root}/tokenize`, cached per provider + model + message
// text. Only used for `flavor: "llamacpp"` providers; failures fall back to estimates and a server that
// lacks the endpoint is remembered as unsupported for the session.

import { IMAGE_TOKENS, MESSAGE_OVERHEAD, estimateMessageTokens, imageCount, promptTextOf, type TokenCounter } from "./context";
import { fetchJson, joinUrl } from "./providers/common";
import { headersFor, serverRoot } from "./providers/openai";
import type { Message, ProviderConfig } from "./types";

const MAX_CACHE = 5000;
const cache = new Map<string, number>();
const inflight = new Map<string, Promise<number | undefined>>();
const unsupported = new Set<string>();

/** FNV-1a (32-bit) + length: a cheap, stable key for a message's text. */
export function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(36)}.${s.length}`;
}

export const canTokenize = (cfg: Pick<ProviderConfig, "id" | "kind" | "flavor">) =>
  cfg.kind === "openai" && cfg.flavor === "llamacpp" && !unsupported.has(cfg.id);

const keyFor = (cfg: ProviderConfig, modelId: string, m: Message, text: string) => `${cfg.id}|${modelId}|${m.id}|${hashText(text)}`;

/** Token count of `text` on the server; undefined when it can't say (never throws). */
export async function tokenizeText(cfg: ProviderConfig, apiKey: string | undefined, text: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const j = await fetchJson<{ tokens?: unknown[] }>({
      url: joinUrl(serverRoot(cfg.baseUrl), "/tokenize"),
      method: "POST",
      headers: headersFor(cfg, apiKey),
      body: JSON.stringify({ content: text }),
      timeoutMs: 10000,
      signal,
    });
    if (!Array.isArray(j?.tokens)) {
      unsupported.add(cfg.id);
      return undefined;
    }
    return j.tokens.length;
  } catch (e) {
    const status = (e as { status?: number }).status;
    // The endpoint is missing or refuses us: stop asking. Transport errors (server down) are retried later.
    if (status !== undefined && ((status >= 400 && status < 500) || status === 501)) unsupported.add(cfg.id);
    return undefined;
  }
}

/**
 * Tokenizes every message that is not cached yet (sequentially; normally only the newest ones).
 * Returns false when some counts are unavailable — the counter then estimates those messages.
 */
export async function primeTokenCounts(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  modelId: string,
  messages: Message[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (!canTokenize(cfg)) return false;
  let ok = true;
  for (const m of messages) {
    if (signal?.aborted) return false;
    const text = promptTextOf(m);
    const key = keyFor(cfg, modelId, m, text);
    if (cache.has(key)) continue;
    if (!text) {
      cache.set(key, 0);
      continue;
    }
    let p = inflight.get(key);
    if (!p) {
      p = tokenizeText(cfg, apiKey, text, signal).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    const n = await p;
    if (n === undefined) {
      if (!canTokenize(cfg)) return false;
      ok = false;
      continue;
    }
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, n);
  }
  return ok;
}

/** Exact counts where cached (text tokens + template overhead + images), estimates elsewhere. */
export function exactCounter(cfg: ProviderConfig, modelId: string): TokenCounter {
  return (m) => {
    const n = cache.get(keyFor(cfg, modelId, m, promptTextOf(m)));
    return n === undefined ? estimateMessageTokens(m) : MESSAGE_OVERHEAD + n + imageCount(m) * IMAGE_TOKENS;
  };
}

/** Test hook. */
export function __resetTokenizeCache() {
  cache.clear();
  inflight.clear();
  unsupported.clear();
}
