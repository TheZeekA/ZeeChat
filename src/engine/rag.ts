// Retrieval for knowledge bases attached to a chat: embed the latest user message, hybrid-search the
// attached KBs (Rust `kb_search`: cosine + BM25 fused with RRF), optionally rerank with a llama.cpp
// reranker, then cap the excerpts to a token budget and render them as numbered <context> blocks.
// The blocks go into the latest user turn of the request only; they are never stored with the message.

import { estimateTokens, CHARS_PER_TOKEN } from "./context";
import { embedTexts, formatForEmbedding } from "./embeddings";
import type { KbHit, KnowledgeBase } from "./ipc";
import { fetchJson, joinUrl } from "./providers/common";
import { headersFor, serverRoot } from "./providers/openai";
import type { KbSource, KnowledgeSettings, Message, ProviderConfig } from "./types";

/** Share of the prompt budget retrieved excerpts may use. */
export const RETRIEVAL_SHARE = 0.3;
/** Excerpt budget when the context window is unknown (hosted models without a reported limit). */
export const DEFAULT_RETRIEVAL_TOKENS = 4000;
/** Candidates fetched for the reranker (it keeps `topK` of them). */
export const RERANK_CANDIDATES = 30;

export const RAG_INSTRUCTION =
  "The excerpts below come from the user's documents and may help with the request that follows them. " +
  "Cite the excerpts you rely on by their number in brackets, e.g. [1]. If they don't contain the answer, say so rather than guessing.";

export interface Retrieval {
  /** Text put in front of the latest user message (instruction + <context> blocks); "" when nothing was found. */
  block: string;
  sources: KbSource[];
  /** Estimated tokens of `block`. */
  tokens: number;
  /** Things the user should know (fell back to keyword search, needs re-index…). */
  notices: string[];
  /** Full excerpt text by chunk id (for tests / debugging). */
  texts?: Record<number, string>;
}

/** Excerpt budget for a prompt budget (undefined = window unknown). */
export const retrievalCap = (budget: number | undefined) =>
  budget === undefined ? DEFAULT_RETRIEVAL_TOKENS : Math.max(256, Math.floor(budget * RETRIEVAL_SHARE));

/** The user's own words in a message (attachments excluded): the search query. */
export function userQueryText(m: Message): string {
  return m.parts
    .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim()
    .slice(0, 2000);
}

export const sourceLabel = (doc: string, heading?: string | null) => (heading ? `${doc} › ${heading}` : doc);

const attr = (s: string) => s.replace(/"/g, "'").replace(/[\r\n]+/g, " ");

function contextBlock(n: number, source: string, text: string): string {
  return `<context source="${attr(source)}" n="${n}">\n${text.replace(/<\/context>/gi, "</ context>")}\n</context>`;
}

/**
 * Renders hits (best first) into numbered context blocks within `maxTokens`. Hits that don't fit are
 * skipped (a smaller later one may still fit); the first one is shortened rather than dropped.
 */
export function buildRetrieval(hits: KbHit[], maxTokens: number): Retrieval {
  const blocks: string[] = [];
  const sources: KbSource[] = [];
  const texts: Record<number, string> = {};
  let used = estimateTokens(RAG_INSTRUCTION);
  for (const h of hits) {
    const n = sources.length + 1;
    const source = sourceLabel(h.docName, h.heading);
    let block = contextBlock(n, source, h.text);
    let t = estimateTokens(block);
    if (used + t > maxTokens) {
      if (sources.length) continue;
      const room = Math.floor((maxTokens - used - estimateTokens(contextBlock(n, source, ""))) * CHARS_PER_TOKEN);
      if (room < 200) break;
      block = contextBlock(n, source, `${h.text.slice(0, room - 1)}…`);
      t = estimateTokens(block);
    }
    blocks.push(block);
    texts[h.chunkId] = h.text;
    used += t;
    sources.push({ n, doc: h.docName, ...(h.heading ? { heading: h.heading } : {}), kbId: h.kbId, chunkId: h.chunkId, score: Math.round(h.score * 10000) / 10000 });
  }
  if (!sources.length) return { block: "", sources: [], tokens: 0, notices: [] };
  const block = `${RAG_INSTRUCTION}\n\n${blocks.join("\n\n")}`;
  return { block, sources, tokens: estimateTokens(block), notices: [], texts };
}

/** `messages` with the retrieved block put in front of the latest user message's text (a copy). */
export function withRetrievedContext(messages: Message[], block: string): Message[] {
  if (!block) return messages;
  let idx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      idx = i;
      break;
    }
  }
  if (idx === -1) return messages;
  const out = messages.slice();
  out[idx] = { ...messages[idx], parts: [{ type: "text", text: block }, ...messages[idx].parts] };
  return out;
}

/** llama.cpp `/v1/rerank`: indices of `documents` with relevance scores, best first. Throws on failure. */
export async function rerank(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  model: string,
  query: string,
  documents: string[],
  topN: number,
  signal?: AbortSignal,
): Promise<Array<{ index: number; score: number }>> {
  const r = await fetchJson<{ results?: Array<{ index?: number; relevance_score?: number }> }>({
    url: joinUrl(serverRoot(cfg.baseUrl), "/v1/rerank"),
    method: "POST",
    headers: headersFor(cfg, apiKey),
    body: JSON.stringify({ model, query, documents, top_n: topN }),
    signal,
    timeoutMs: 60_000,
  });
  const results = (r.results ?? [])
    .filter((x) => typeof x.index === "number" && x.index >= 0 && x.index < documents.length && typeof x.relevance_score === "number")
    .map((x) => ({ index: x.index!, score: x.relevance_score! }));
  if (!results.length) throw new Error("reranker returned no results");
  return results.sort((a, b) => b.score - a.score).slice(0, topN);
}

export interface RetrieveDeps {
  /** The KBs attached to the chat. */
  kbs: KnowledgeBase[];
  providers: ProviderConfig[];
  settings: KnowledgeSettings;
  apiKeyFor(cfg: ProviderConfig): Promise<string | undefined>;
  search(kbIds: string[], queryVec: number[] | null, queryText: string, k: number): Promise<KbHit[]>;
  embed?: typeof embedTexts;
  rerank?: typeof rerank;
}

/**
 * Finds the excerpts for `query` in the attached KBs. KBs are grouped by embedding model (each group
 * needs its own query vector); a group whose query can't be embedded still gets keyword search.
 */
export async function retrieve(query: string, maxTokens: number, deps: RetrieveDeps, signal?: AbortSignal): Promise<Retrieval | undefined> {
  const q = query.trim();
  if (!q || !deps.kbs.length) return undefined;
  const embed = deps.embed ?? embedTexts;
  const topK = Math.max(1, deps.settings.topK || 6);
  const enabled = (id: string) => deps.providers.find((p) => p.id === id && p.enabled);
  const rr = deps.settings.rerank;
  const rrCfg = rr ? enabled(rr.providerId) : undefined;
  const k = rrCfg ? Math.max(RERANK_CANDIDATES, topK) : topK;
  const notices: string[] = [];

  const groups = new Map<string, KnowledgeBase[]>();
  for (const kb of deps.kbs) {
    const key = `${kb.embedProviderId}\u0000${kb.embedModel}`;
    groups.set(key, [...(groups.get(key) ?? []), kb]);
  }

  let hits: KbHit[] = [];
  for (const group of groups.values()) {
    const { embedProviderId, embedModel } = group[0];
    const names = group.map((g) => `"${g.name}"`).join(", ");
    const cfg = enabled(embedProviderId);
    let vec: number[] | null = null;
    if (!cfg) {
      notices.push(`The embedding provider of ${names} is unavailable; used keyword search only.`);
    } else {
      try {
        [vec] = await embed(cfg, await deps.apiKeyFor(cfg), embedModel, [formatForEmbedding(embedModel, "query", q)], signal);
      } catch (e) {
        if (signal?.aborted) return undefined;
        notices.push(`Couldn't embed the question with ${embedModel} (${e instanceof Error ? e.message : String(e)}); used keyword search only.`);
      }
    }
    if (vec) {
      for (const kb of group) {
        if (kb.dims && kb.dims !== vec.length) notices.push(`"${kb.name}" was indexed with a different embedding model; re-index it in Settings → Knowledge.`);
      }
    }
    hits.push(...(await deps.search(group.map((g) => g.id), vec, q, k)));
  }
  if (signal?.aborted) return undefined;
  if (groups.size > 1) hits.sort((a, b) => b.score - a.score);
  const seen = new Set<number>();
  hits = hits.filter((h) => !seen.has(h.chunkId) && seen.add(h.chunkId)).slice(0, k);

  if (rrCfg && rr && hits.length > 1) {
    try {
      const order = await (deps.rerank ?? rerank)(rrCfg, await deps.apiKeyFor(rrCfg), rr.modelId, q, hits.map((h) => h.text), topK, signal);
      hits = order.map((o) => ({ ...hits[o.index], score: o.score }));
    } catch {
      // Reranker unavailable: keep the fused ranking.
      hits = hits.slice(0, topK);
    }
  } else {
    hits = hits.slice(0, topK);
  }

  const out = buildRetrieval(hits, maxTokens);
  out.notices = [...notices, ...out.notices];
  return out;
}
