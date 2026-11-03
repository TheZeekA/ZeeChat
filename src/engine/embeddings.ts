// Embeddings through the user's providers (knowledge bases): Ollama `/api/embed` and OpenAI-compatible
// `/embeddings` (llama.cpp, LM Studio, OpenAI…), the query/document prefixes embedding models were trained
// with, and listing the embedding models a provider offers (the chat model lists hide them).

import { fetchJson, joinUrl } from "./providers/common";
import { headersFor } from "./providers/openai";
import type { ProviderConfig } from "./types";

export type EmbedRole = "query" | "document";

const QWEN3_QUERY = "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";
const RETRIEVAL_INSTRUCTION = "Represent this sentence for searching relevant passages: ";

/** Ids that look like embedding models (used where the server has no capability flag). */
const EMBED_RE = /embed|(^|[/_:.-])bge([-_:.]|$)|(^|[/_:.-])(multilingual-)?e5([-_:.]|$)|minilm|nomic|(^|[/_:.-])gte([-_:.]|$)|arctic-embed|granite-embedding/i;

export const isEmbeddingModelId = (id: string) => EMBED_RE.test(id);

/**
 * The prefix a model expects before a search query / an indexed passage. Asymmetric models retrieve
 * noticeably worse without it; unknown models get none.
 */
export function embedPrefix(model: string, role: EmbedRole): string {
  const id = model.toLowerCase();
  const query = role === "query";
  if (id.includes("nomic-embed")) return query ? "search_query: " : "search_document: ";
  if (/qwen3-?embedding/.test(id)) return query ? QWEN3_QUERY : "";
  if (/embedding-?gemma/.test(id)) return query ? "task: search result | query: " : "title: none | text: ";
  if (id.includes("mxbai-embed")) return query ? RETRIEVAL_INSTRUCTION : "";
  if (/(^|[/_:.-])(multilingual-)?e5([-_:.]|$)/.test(id)) return query ? "query: " : "passage: ";
  // bge v1.5 English/Chinese models take an instruction on queries; bge-m3 takes none.
  if (/bge-(small|base|large)-(en|zh)/.test(id)) return query ? RETRIEVAL_INSTRUCTION : "";
  return "";
}

export const formatForEmbedding = (model: string, role: EmbedRole, text: string) => embedPrefix(model, role) + text;

/** Text embedded for a stored chunk: its heading path gives the passage its context. */
export const documentInput = (model: string, text: string, heading?: string | null) =>
  formatForEmbedding(model, "document", heading ? `${heading}\n\n${text}` : text);

export const canEmbed = (cfg: Pick<ProviderConfig, "kind">) => cfg.kind === "ollama" || cfg.kind === "openai";

/** Embeds `input` (already prefixed) with `model`; one vector per input, in order. */
export async function embedTexts(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  model: string,
  input: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  if (!input.length) return [];
  let vectors: number[][];
  if (cfg.kind === "ollama") {
    const r = await fetchJson<{ embeddings?: number[][] }>({
      url: joinUrl(cfg.baseUrl, "/api/embed"),
      method: "POST",
      headers: headersFor(cfg, apiKey),
      body: JSON.stringify({ model, input }),
      signal,
      timeoutMs: 300_000,
    });
    vectors = r.embeddings ?? [];
  } else if (cfg.kind === "openai") {
    const r = await fetchJson<{ data?: Array<{ embedding?: number[]; index?: number }> }>({
      url: joinUrl(cfg.baseUrl, "/embeddings"),
      method: "POST",
      headers: headersFor(cfg, apiKey),
      body: JSON.stringify({ model, input }),
      signal,
      timeoutMs: 300_000,
    });
    const data = [...(r.data ?? [])];
    if (data.every((d) => typeof d.index === "number")) data.sort((a, b) => a.index! - b.index!);
    vectors = data.map((d) => d.embedding ?? []);
  } else {
    throw new Error(`${cfg.name} can't compute embeddings here. Use an Ollama or OpenAI-compatible provider.`);
  }
  if (vectors.length !== input.length || vectors.some((v) => !Array.isArray(v) || !v.length)) {
    throw new Error(`${model} returned ${vectors.length} embeddings for ${input.length} inputs. Is it an embedding model?`);
  }
  return vectors;
}

/** Runs `fn` over `items` with at most `limit` in flight (keeps local servers responsive). */
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Ollama `/api/show` capability lookups, cached for the session (provider::model → embedding?). */
const ollamaCaps = new Map<string, boolean>();

/**
 * Embedding models a provider offers: Ollama models whose name looks like one or whose `/api/show`
 * capabilities include "embedding"; OpenAI-compatible `/models` ids that look like one.
 */
export async function listEmbeddingModels(cfg: ProviderConfig, apiKey?: string): Promise<string[]> {
  if (cfg.kind === "ollama") {
    const tags = await fetchJson<{ models?: Array<{ name: string }> }>({
      url: joinUrl(cfg.baseUrl, "/api/tags"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15_000,
    });
    const names = (tags.models ?? []).map((m) => m.name).filter((n) => typeof n === "string");
    const found = await mapLimit(names, 4, async (name): Promise<string | undefined> => {
      if (isEmbeddingModelId(name)) return name;
      const key = `${cfg.id}::${name}`;
      let embedding = ollamaCaps.get(key);
      if (embedding === undefined) {
        try {
          const show = await fetchJson<{ capabilities?: string[] }>({
            url: joinUrl(cfg.baseUrl, "/api/show"),
            method: "POST",
            headers: headersFor(cfg, apiKey),
            body: JSON.stringify({ model: name }),
            timeoutMs: 5_000,
          });
          embedding = !!show.capabilities?.includes("embedding");
          ollamaCaps.set(key, embedding);
        } catch {
          embedding = false;
        }
      }
      return embedding ? name : undefined;
    });
    return found.filter((n): n is string => !!n).sort();
  }
  if (cfg.kind === "openai") {
    const data = await fetchJson<{ data?: Array<{ id: string }> }>({
      url: joinUrl(cfg.baseUrl, "/models"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15_000,
    });
    return (data.data ?? [])
      .map((m) => m.id)
      .filter((id) => typeof id === "string" && isEmbeddingModelId(id))
      .sort();
  }
  return [];
}
