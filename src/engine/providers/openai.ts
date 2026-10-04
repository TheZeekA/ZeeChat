// OpenAI Chat Completions adapter. Also serves llama.cpp, LM Studio, OpenRouter, Groq,
// Mistral, DeepSeek, xAI, Together and any other OpenAI-compatible endpoint.

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, ProviderFlavor, StreamEvent } from "../types";
import { REASONING_SERIES_RE } from "../params";
import { createSseParser } from "../sse";
import { createThinkSplitter } from "../think";
import {
  fetchJson,
  guessCapabilities,
  imagesOf,
  isChatModelId,
  joinUrl,
  openStream,
  textOf,
  toolCallsOf,
  toolResultsOf,
} from "./common";

type OaiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Array<Record<string, unknown>> }
  | { role: "assistant"; content: string | null; tool_calls?: Array<Record<string, unknown>> }
  | { role: "tool"; tool_call_id: string; content: string };

/**
 * Builds a Chat Completions body. Standard fields go to every server; llama.cpp / LM Studio extras only
 * when the provider's flavor says that server is behind the URL (hosted APIs reject unknown fields).
 */
export function buildOpenAIBody(req: ChatRequest, flavor: ProviderFlavor = "generic"): Record<string, unknown> {
  const messages: OaiMessage[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });

  for (const m of req.messages) {
    if (m.role === "system") {
      messages.push({ role: "system", content: textOf(m) });
    } else if (m.role === "user") {
      const text = textOf(m);
      const images = imagesOf(m);
      if (images.length === 0) {
        messages.push({ role: "user", content: text });
      } else {
        const content: Array<Record<string, unknown>> = [];
        if (text) content.push({ type: "text", text });
        for (const img of images) {
          content.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.data}` } });
        }
        messages.push({ role: "user", content });
      }
    } else if (m.role === "assistant") {
      const text = textOf(m);
      const calls = toolCallsOf(m);
      const msg: OaiMessage = { role: "assistant", content: text || null };
      if (calls.length) {
        msg.tool_calls = calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        }));
      }
      if (msg.content !== null || msg.tool_calls) messages.push(msg);
    } else if (m.role === "tool") {
      for (const r of toolResultsOf(m)) {
        messages.push({ role: "tool", tool_call_id: r.toolCallId, content: r.content });
      }
    }
  }

  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
  const set = (key: string, v: unknown) => {
    if (v !== undefined) body[key] = v;
  };
  // OpenAI reasoning-series models reject `max_tokens` and non-default sampling params.
  const reasoningSeries = flavor === "generic" && REASONING_SERIES_RE.test(req.model);
  if (!reasoningSeries) {
    set("temperature", req.temperature);
    set("top_p", req.topP);
    set("presence_penalty", req.presencePenalty);
    set("frequency_penalty", req.frequencyPenalty);
  }
  if (req.maxTokens !== undefined) {
    if (reasoningSeries) body.max_completion_tokens = req.maxTokens;
    else body.max_tokens = req.maxTokens;
  }
  set("seed", req.seed);
  if (req.stop?.length) body.stop = req.stop;
  if (req.responseFormat) {
    body.response_format =
      req.responseFormat.type === "json"
        ? { type: "json_object" }
        : { type: "json_schema", json_schema: { name: "response", schema: req.responseFormat.schema } };
  }

  if (flavor === "llamacpp" || flavor === "lmstudio") {
    set("top_k", req.topK);
    set("min_p", req.minP);
    set("repeat_penalty", req.repeatPenalty);
  }
  if (flavor === "llamacpp") {
    set("repeat_last_n", req.repeatLastN);
    set("dry_multiplier", req.dryMultiplier);
    set("dry_base", req.dryBase);
    set("dry_allowed_length", req.dryAllowedLength);
    set("xtc_probability", req.xtcProbability);
    set("xtc_threshold", req.xtcThreshold);
    set("top_n_sigma", req.topNSigma);
    // Reuse the KV cache for the shared prompt prefix between turns.
    body.cache_prompt = true;
    if (req.reasoning !== undefined) {
      const kwargs: Record<string, unknown> = { enable_thinking: req.reasoning !== false };
      if (typeof req.reasoning === "string") {
        kwargs.reasoning_effort = req.reasoning;
        body.reasoning_effort = req.reasoning;
      }
      body.chat_template_kwargs = kwargs;
    }
  } else if (reasoningSeries && typeof req.reasoning === "string") {
    body.reasoning_effort = req.reasoning;
  }
  return body;
}

interface OaiChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string } | string;
}

export async function* parseOpenAIStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  const think = createThinkSplitter();
  let finish: string | undefined;
  let usage: StreamEvent | undefined;
  let done = false;

  const handle = function* (data: string): Generator<StreamEvent> {
    if (data.trim() === "[DONE]") {
      done = true;
      return;
    }
    let chunk: OaiChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.error) {
      const msg = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "provider error");
      yield { type: "error", message: msg };
      done = true;
      return;
    }
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta) {
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) yield { type: "reasoning", delta: reasoning };
      if (delta.content) {
        for (const seg of think.push(delta.content)) {
          yield { type: seg.kind === "reasoning" ? "reasoning" : "text", delta: seg.text };
        }
      }
      for (const tc of delta.tool_calls ?? []) {
        const ev: StreamEvent = { type: "tool_call", argsDelta: tc.function?.arguments ?? "" };
        if (tc.index !== undefined) ev.index = tc.index;
        if (tc.id) ev.id = tc.id;
        if (tc.function?.name) ev.name = tc.function.name;
        yield ev;
      }
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (chunk.usage) {
      usage = { type: "usage", tokensIn: chunk.usage.prompt_tokens, tokensOut: chunk.usage.completion_tokens };
    }
  };

  for await (const bytes of body) {
    for (const msg of sse.push(bytes)) {
      yield* handle(msg.data);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) {
    for (const msg of sse.flush()) yield* handle(msg.data);
  }
  for (const seg of think.flush()) {
    yield { type: seg.kind === "reasoning" ? "reasoning" : "text", delta: seg.text };
  }
  if (usage) yield usage;
  yield { type: "done", finishReason: finish ?? "stop" };
}

export function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

/** Server root for native (non-/v1) endpoints: base URL without a trailing `/v1`. */
export const serverRoot = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");

/** GET that never throws: undefined on any failure (404 on servers without the endpoint, etc.). */
async function probe<T>(cfg: ProviderConfig, apiKey: string | undefined, path: string): Promise<T | undefined> {
  try {
    return await fetchJson<T>({ url: joinUrl(serverRoot(cfg.baseUrl), path), method: "GET", headers: headersFor(cfg, apiKey), timeoutMs: 5000 });
  } catch {
    return undefined;
  }
}

interface LlamaProps {
  n_ctx?: number;
  default_generation_settings?: { n_ctx?: number };
  modalities?: { vision?: boolean };
}

interface LmsEntry {
  id?: string;
  key?: string;
  type?: string;
  max_context_length?: number;
  capabilities?: { vision?: boolean };
  size_bytes?: number;
}

interface LmsModel {
  id: string;
  type: string;
  contextLength?: number;
  vision?: boolean;
  sizeBytes?: number;
}

/**
 * LM Studio's native model listing: `/api/v1/models` (`{models:[{key, type, max_context_length,
 * capabilities}]}`) on current versions, `/api/v0/models` (`{data:[{id, type: llm|vlm|embeddings}]}`)
 * on older ones. Undefined when neither answers with typed entries (i.e. not LM Studio).
 */
async function lmStudioModels(cfg: ProviderConfig, apiKey: string | undefined): Promise<LmsModel[] | undefined> {
  for (const path of ["/api/v1/models", "/api/v0/models"]) {
    const j = await probe<{ models?: LmsEntry[]; data?: LmsEntry[] }>(cfg, apiKey, path);
    const list = Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : undefined;
    if (!list) continue;
    const out: LmsModel[] = [];
    for (const e of list) {
      const id = e?.key ?? e?.id;
      if (typeof id !== "string" || typeof e.type !== "string" || typeof e.max_context_length !== "number") continue;
      const m: LmsModel = { id, type: e.type, contextLength: e.max_context_length };
      if (typeof e.capabilities?.vision === "boolean") m.vision = e.capabilities.vision;
      else if (e.type === "vlm") m.vision = true;
      if (typeof e.size_bytes === "number") m.sizeBytes = e.size_bytes;
      out.push(m);
    }
    if (out.length || list.length === 0) return out;
  }
  return undefined;
}

const isLlamaProps = (p: LlamaProps | undefined) =>
  !!p && typeof p === "object" && (!!p.default_generation_settings || typeof p.n_ctx === "number");

/** llama.cpp answers /props; LM Studio answers its native model listing; anything else is generic. */
export async function detectFlavor(cfg: ProviderConfig, apiKey?: string): Promise<ProviderFlavor> {
  if (isLlamaProps(await probe<LlamaProps>(cfg, apiKey, "/props"))) return "llamacpp";
  if (await lmStudioModels(cfg, apiKey)) return "lmstudio";
  return "generic";
}

/** Adds what the local server knows (context length, vision, size) to the plain /models listing. */
async function enrichModels(cfg: ProviderConfig, apiKey: string | undefined, models: ModelInfo[]): Promise<ModelInfo[]> {
  if (cfg.flavor === "llamacpp") {
    const props = await probe<LlamaProps>(cfg, apiKey, "/props");
    if (!isLlamaProps(props)) return models;
    const ctx = props!.default_generation_settings?.n_ctx ?? props!.n_ctx;
    const vision = props!.modalities?.vision;
    return models.map((m) => ({
      ...m,
      ...(typeof ctx === "number" && ctx > 0 ? { contextLength: ctx } : {}),
      ...(typeof vision === "boolean" ? { vision } : {}),
    }));
  }
  if (cfg.flavor === "lmstudio") {
    const lms = await lmStudioModels(cfg, apiKey);
    if (!lms) return models;
    const byId = new Map(lms.map((m) => [m.id, m]));
    return models
      .filter((m) => !/^embedding/.test(byId.get(m.id)?.type ?? ""))
      .map((m) => {
        const info = byId.get(m.id);
        if (!info) return m;
        const out: ModelInfo = { ...m };
        if (info.contextLength) out.contextLength = info.contextLength;
        if (info.vision !== undefined) out.vision = info.vision;
        if (info.sizeBytes) out.sizeBytes = info.sizeBytes;
        return out;
      });
  }
  return models;
}

export const openaiAdapter: ProviderAdapter = {
  kind: "openai",

  async listModels(cfg, apiKey) {
    const data = await fetchJson<{ data?: Array<{ id: string }> }>({
      url: joinUrl(cfg.baseUrl, "/models"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15000,
    });
    const models: ModelInfo[] = (data.data ?? [])
      .map((m) => m.id)
      .filter((id) => typeof id === "string" && isChatModelId(id))
      .sort()
      .map((id) => ({ id, ...guessCapabilities(id) }));
    return enrichModels(cfg, apiKey, models);
  },

  detectFlavor,

  async *chat(cfg, apiKey, req, signal) {
    const ctx = { name: cfg.name, baseUrl: cfg.baseUrl };
    const send = (body: Record<string, unknown>) =>
      openStream(
        { url: joinUrl(cfg.baseUrl, "/chat/completions"), method: "POST", headers: headersFor(cfg, apiKey), body: JSON.stringify(body), signal },
        ctx,
      );
    const body = buildOpenAIBody(req, cfg.flavor);
    let opened = await send(body);
    // Some OpenAI-compatible servers reject `stream_options`; retry once without it.
    if (!opened.ok && opened.event.type === "error" && opened.event.status === 400 && /stream_options/i.test(opened.body ?? "")) {
      const { stream_options: _dropped, ...rest } = body;
      opened = await send(rest);
    }
    if (!opened.ok) {
      yield opened.event;
      return;
    }
    yield* parseOpenAIStream(opened.res.body);
  },
};
