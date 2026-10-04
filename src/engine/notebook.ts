// Notebook (raw completion) mode: the document is the prompt and the model continues it, with no chat
// template. Three wire formats: Ollama `/api/generate {raw: true}` (NDJSON), llama.cpp's native
// `/completion` (SSE `{content, stop}`), and the OpenAI-compatible legacy `/completions` (SSE
// `choices[0].text`). Anthropic and Gemini have no raw-completion API and are not offered.

import { createNdjsonParser } from "./ndjson";
import { requestParams } from "./params";
import { joinUrl, openStream } from "./providers/common";
import { keepAliveValue, ollamaUsage } from "./providers/ollama";
import { headersFor, serverRoot } from "./providers/openai";
import { isLlamaServer } from "./flavor";
import { markSlotsUnknown } from "./slots";
import { createSseParser } from "./sse";
import type { ChatRequest, GenParams, ProviderConfig, Settings, StreamEvent, UsageEvent } from "./types";

export type CompletionBackend = "ollama" | "llamacpp" | "openai";

/** Output tokens requested when the notebook sets no limit (raw completion otherwise runs to the context end). */
export const DEFAULT_NOTEBOOK_MAX_TOKENS = 512;

/** How a provider does raw completion; undefined = it can't (Anthropic, Gemini). */
export function completionBackend(cfg: Pick<ProviderConfig, "kind" | "flavor">): CompletionBackend | undefined {
  if (cfg.kind === "ollama") return "ollama";
  // llama-swap routes `/completion` by the body's `model` to that model's llama-server.
  if (cfg.kind === "openai") return isLlamaServer(cfg.flavor) ? "llamacpp" : "openai";
  return undefined;
}

/** Resolved request-level params for a notebook (same layering as chats; the notebook's params are the top layer). */
export type CompletionParams = Omit<ChatRequest, "model" | "messages" | "stream" | "reasoning" | "system" | "tools" | "prefill" | "logprobs">;

export function notebookParams(cfg: ProviderConfig, modelId: string, settings: Settings, params: GenParams | undefined): CompletionParams {
  const { reasoning: _r, responseFormat: _f, ...rest } = requestParams(cfg, modelId, settings, { params });
  return { ...rest, maxTokens: rest.maxTokens ?? DEFAULT_NOTEBOOK_MAX_TOKENS };
}

const put = (o: Record<string, unknown>, key: string, v: unknown) => {
  if (v !== undefined) o[key] = v;
};

// ---- request bodies ------------------------------------------------------------------

export function buildOllamaGenerateBody(model: string, prompt: string, p: CompletionParams): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  put(options, "num_ctx", p.numCtx);
  put(options, "temperature", p.temperature);
  put(options, "top_p", p.topP);
  put(options, "top_k", p.topK);
  put(options, "min_p", p.minP);
  put(options, "repeat_penalty", p.repeatPenalty);
  put(options, "repeat_last_n", p.repeatLastN);
  put(options, "presence_penalty", p.presencePenalty);
  put(options, "frequency_penalty", p.frequencyPenalty);
  put(options, "seed", p.seed);
  if (p.stop?.length) options.stop = p.stop;
  put(options, "num_predict", p.maxTokens);
  const body: Record<string, unknown> = { model, prompt, raw: true, stream: true };
  if (Object.keys(options).length) body.options = options;
  if (p.keepAlive !== undefined && p.keepAlive.trim() !== "") body.keep_alive = keepAliveValue(p.keepAlive);
  return body;
}

export function buildLlamacppCompletionBody(prompt: string, p: CompletionParams): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt, stream: true, cache_prompt: true };
  put(body, "n_predict", p.maxTokens);
  put(body, "temperature", p.temperature);
  put(body, "top_p", p.topP);
  put(body, "top_k", p.topK);
  put(body, "min_p", p.minP);
  put(body, "repeat_penalty", p.repeatPenalty);
  put(body, "repeat_last_n", p.repeatLastN);
  put(body, "presence_penalty", p.presencePenalty);
  put(body, "frequency_penalty", p.frequencyPenalty);
  put(body, "seed", p.seed);
  if (p.stop?.length) body.stop = p.stop;
  put(body, "dry_multiplier", p.dryMultiplier);
  put(body, "dry_base", p.dryBase);
  put(body, "dry_allowed_length", p.dryAllowedLength);
  put(body, "xtc_probability", p.xtcProbability);
  put(body, "xtc_threshold", p.xtcThreshold);
  put(body, "top_n_sigma", p.topNSigma);
  return body;
}

/** Legacy Completions body. Standard fields only, plus the sampler subset LM Studio accepts. */
export function buildOpenAICompletionBody(model: string, prompt: string, p: CompletionParams, flavor?: ProviderConfig["flavor"]): Record<string, unknown> {
  const body: Record<string, unknown> = { model, prompt, stream: true };
  put(body, "max_tokens", p.maxTokens);
  put(body, "temperature", p.temperature);
  put(body, "top_p", p.topP);
  put(body, "presence_penalty", p.presencePenalty);
  put(body, "frequency_penalty", p.frequencyPenalty);
  put(body, "seed", p.seed);
  if (p.stop?.length) body.stop = p.stop.slice(0, 4); // OpenAI allows at most 4
  if (flavor === "lmstudio") {
    put(body, "top_k", p.topK);
    put(body, "min_p", p.minP);
    put(body, "repeat_penalty", p.repeatPenalty);
  }
  return body;
}

// ---- stream parsers ------------------------------------------------------------------

export async function* parseOllamaGenerateStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const ndjson = createNdjsonParser();
  let finish: string | undefined;
  let usage: UsageEvent | undefined;
  const handle = function* (raw: unknown): Generator<StreamEvent, boolean> {
    const c = raw as { response?: string; done?: boolean; done_reason?: string; error?: string };
    if (c.error) {
      yield { type: "error", message: c.error };
      return true;
    }
    if (c.response) yield { type: "text", delta: c.response };
    if (c.done) {
      finish = c.done_reason;
      usage = ollamaUsage(c as Parameters<typeof ollamaUsage>[0]);
    }
    return false;
  };
  for await (const bytes of body) {
    for (const obj of ndjson.push(bytes)) if (yield* handle(obj)) return;
  }
  for (const obj of ndjson.flush()) if (yield* handle(obj)) return;
  if (usage) yield usage;
  yield { type: "done", finishReason: finish ?? "stop" };
}

interface LlamaChunk {
  content?: string;
  stop?: boolean;
  stop_type?: string;
  tokens_predicted?: number;
  tokens_evaluated?: number;
  timings?: { prompt_n?: number; prompt_ms?: number; predicted_n?: number; predicted_ms?: number; predicted_per_second?: number; cache_n?: number };
  error?: { message?: string } | string;
}

function llamaUsage(c: LlamaChunk): UsageEvent | undefined {
  const t = c.timings;
  if (!t && c.tokens_predicted === undefined) return undefined;
  const usage: UsageEvent = { type: "usage", tokensOut: t?.predicted_n ?? c.tokens_predicted };
  const cached = t?.cache_n ?? 0;
  const promptN = t?.prompt_n ?? c.tokens_evaluated;
  if (promptN !== undefined) usage.tokensIn = promptN + cached;
  if (cached > 0) usage.cachedTokens = cached;
  if (t?.predicted_ms) usage.evalMs = Math.round(t.predicted_ms);
  if (t?.predicted_per_second) usage.tokensPerSecond = Math.round(t.predicted_per_second * 10) / 10;
  if (t?.prompt_ms) usage.promptMs = Math.round(t.prompt_ms);
  return usage;
}

const errorText = (e: LlamaChunk["error"]) => (typeof e === "string" ? e : (e?.message ?? "Unknown server error"));

export async function* parseLlamacppCompletionStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  let finish: string | undefined;
  let usage: UsageEvent | undefined;
  const handle = function* (data: string): Generator<StreamEvent, boolean> {
    if (data === "[DONE]") return false;
    let c: LlamaChunk;
    try {
      c = JSON.parse(data) as LlamaChunk;
    } catch {
      return false;
    }
    if (c.error) {
      yield { type: "error", message: errorText(c.error) };
      return true;
    }
    if (c.content) yield { type: "text", delta: c.content };
    if (c.stop) {
      finish = c.stop_type === "limit" ? "length" : "stop";
      usage = llamaUsage(c);
    }
    return false;
  };
  for await (const bytes of body) {
    for (const m of sse.push(bytes)) if (yield* handle(m.data)) return;
  }
  for (const m of sse.flush()) if (yield* handle(m.data)) return;
  if (usage) yield usage;
  yield { type: "done", finishReason: finish ?? "stop" };
}

interface OaiCompletionChunk {
  choices?: Array<{ text?: string; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string } | string;
}

export async function* parseOpenAICompletionStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  let finish: string | undefined;
  let usage: UsageEvent | undefined;
  const handle = function* (data: string): Generator<StreamEvent, boolean> {
    if (data === "[DONE]") return false;
    let c: OaiCompletionChunk;
    try {
      c = JSON.parse(data) as OaiCompletionChunk;
    } catch {
      return false;
    }
    if (c.error) {
      yield { type: "error", message: errorText(c.error) };
      return true;
    }
    const choice = c.choices?.[0];
    if (choice?.text) yield { type: "text", delta: choice.text };
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (c.usage) usage = { type: "usage", tokensIn: c.usage.prompt_tokens, tokensOut: c.usage.completion_tokens };
    return false;
  };
  for await (const bytes of body) {
    for (const m of sse.push(bytes)) if (yield* handle(m.data)) return;
  }
  for (const m of sse.flush()) if (yield* handle(m.data)) return;
  if (usage) yield usage;
  yield { type: "done", finishReason: finish ?? "stop" };
}

// ---- request -----------------------------------------------------------------------

export interface CompletionRequest {
  model: string;
  prompt: string;
  params: CompletionParams;
}

/** URL + body for a raw completion on this provider (undefined when it has no raw-completion API). */
export function completionRequest(cfg: ProviderConfig, req: CompletionRequest): { url: string; body: Record<string, unknown> } | undefined {
  switch (completionBackend(cfg)) {
    case "ollama":
      return { url: joinUrl(cfg.baseUrl, "/api/generate"), body: buildOllamaGenerateBody(req.model, req.prompt, req.params) };
    case "llamacpp":
      return {
        url: joinUrl(serverRoot(cfg.baseUrl), "/completion"),
        body: { ...(cfg.flavor === "llamaswap" ? { model: req.model } : {}), ...buildLlamacppCompletionBody(req.prompt, req.params) },
      };
    case "openai":
      return { url: joinUrl(cfg.baseUrl, "/completions"), body: buildOpenAICompletionBody(req.model, req.prompt, req.params, cfg.flavor) };
    default:
      return undefined;
  }
}

/** Streams a raw completion: `text` deltas, then optional `usage`, then `done` (or a single `error`). */
export async function* streamCompletion(cfg: ProviderConfig, apiKey: string | undefined, req: CompletionRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
  const r = completionRequest(cfg, req);
  if (!r) {
    yield { type: "error", message: `${cfg.name} doesn't offer raw text completion.` };
    return;
  }
  // llama.cpp: the completion takes any free slot (possibly a chat's persisted one).
  if (completionBackend(cfg) === "llamacpp") markSlotsUnknown(cfg, req.model);
  const opened = await openStream(
    { url: r.url, method: "POST", headers: headersFor(cfg, apiKey), body: JSON.stringify(r.body), signal },
    { name: cfg.name, baseUrl: cfg.baseUrl },
  );
  if (!opened.ok) {
    const ev = opened.event;
    if (ev.type === "error" && ev.status === 404 && completionBackend(cfg) === "openai") {
      yield { type: "error", status: 404, message: `${cfg.name} has no /completions endpoint (raw completion isn't supported by this server).` };
    } else yield ev;
    return;
  }
  const backend = completionBackend(cfg);
  const parse = backend === "ollama" ? parseOllamaGenerateStream : backend === "llamacpp" ? parseLlamacppCompletionStream : parseOpenAICompletionStream;
  yield* parse(opened.res.body);
}
