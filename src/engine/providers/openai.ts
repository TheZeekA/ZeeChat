// OpenAI Chat Completions adapter. Also serves llama.cpp, LM Studio, OpenRouter, Groq,
// Mistral, DeepSeek, xAI, Together and any other OpenAI-compatible endpoint.

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, ProviderFlavor, StreamEvent, UsageEvent } from "../types";
import { readAllText, streamRequest } from "../http";
import { alignTokens, createTokenDecoder, isLogprobsRejection, LOGPROBS_NOTICE, logprobsRejected, markLogprobsRejected, TOP_LOGPROBS, withoutLogprobs, type RawLogprob } from "../logprobs";
import { isLlamaServer } from "../flavor";
import { isLlamaSwapListing, listStatus, llamaServerBase, parseLaunchCmd, runningModels, type SwapListEntry } from "../llamaswap";
import { REASONING_SERIES_RE } from "../params";
import { markSlotsUnknown } from "../slots";
import { createSseParser } from "../sse";
import { createThinkSplitter, thinkEvents } from "../think";
import {
  createStreamCheck,
  fetchJson,
  guessCapabilities,
  imagesOf,
  isChatModelId,
  joinUrl,
  openStream,
  serverRoot,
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
 * llama-swap forwards the body untouched to llama-server, so it gets the llama.cpp extras too.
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
  // llama.cpp (and LM Studio) treat a final assistant message as a prefill to continue; hosted APIs don't.
  if (req.prefill && (isLlamaServer(flavor) || flavor === "lmstudio")) messages.push({ role: "assistant", content: req.prefill });

  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
  };
  // llama.cpp and LM Studio don't stop a model from writing a tool call when tool_choice is "none" (it is
  // only left unparsed), and a prompt that still lists the tools invites one: leave them out instead.
  const noToolsInPrompt = req.toolChoice === "none" && (isLlamaServer(flavor) || flavor === "lmstudio");
  if (req.tools?.length && !noToolsInPrompt) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    if (req.toolChoice) body.tool_choice = req.toolChoice;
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
  // OpenAI (and most hosted APIs) accept at most 4 stop sequences.
  if (req.stop?.length) body.stop = flavor === "generic" ? req.stop.slice(0, 4) : req.stop;
  if (req.responseFormat) {
    // LM Studio rejects `json_object`; any-object schema means the same there.
    const schema = req.responseFormat.type === "json" ? (flavor === "lmstudio" ? { type: "object" } : undefined) : req.responseFormat.schema;
    body.response_format = schema ? { type: "json_schema", json_schema: { name: "response", schema } } : { type: "json_object" };
  }

  if (isLlamaServer(flavor) || flavor === "lmstudio") {
    set("top_k", req.topK);
    set("min_p", req.minP);
    set("repeat_penalty", req.repeatPenalty);
  }
  if (isLlamaServer(flavor)) {
    set("repeat_last_n", req.repeatLastN);
    set("dry_multiplier", req.dryMultiplier);
    set("dry_base", req.dryBase);
    set("dry_allowed_length", req.dryAllowedLength);
    set("xtc_probability", req.xtcProbability);
    set("xtc_threshold", req.xtcThreshold);
    set("top_n_sigma", req.topNSigma);
    // Reuse the KV cache for the shared prompt prefix between turns.
    body.cache_prompt = true;
    // Slot persistence: the chat's own slot, whose KV cache was restored from disk (slots.ts).
    set("id_slot", req.idSlot);
    // Stream prompt-processing progress (`prompt_progress` chunks); older servers ignore it.
    body.return_progress = true;
    // Lets "Answer now" end the reasoning early via /v1/chat/completions/control (feature-detected).
    if (req.reasoning !== false) body.reasoning_control = true;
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
  if (req.logprobs) {
    body.logprobs = true;
    body.top_logprobs = TOP_LOGPROBS;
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
    /** With `logprobs: true`: the tokens of this chunk. */
    logprobs?: { content?: RawLogprob[] | null } | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null } | null;
  error?: { message?: string } | string;
  id?: string;
  /** llama.cpp: final chunk timings. */
  timings?: {
    cache_n?: number;
    prompt_n?: number;
    prompt_ms?: number;
    prompt_per_second?: number;
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
  };
  /** llama.cpp with `return_progress`: prompt-processing progress. */
  prompt_progress?: { total?: number; cache?: number; processed?: number; time_ms?: number };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Folds a chunk's `usage` / llama.cpp `timings` into the usage event reported at the end. */
function mergeUsage(prev: UsageEvent | undefined, chunk: OaiChunk): UsageEvent | undefined {
  const u = chunk.usage;
  const t = chunk.timings;
  if (!u && !t) return prev;
  const out: UsageEvent = { ...(prev ?? { type: "usage" }) };
  const put = <K extends keyof UsageEvent>(k: K, v: UsageEvent[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  if (u) {
    put("tokensIn", num(u.prompt_tokens));
    put("tokensOut", num(u.completion_tokens));
    put("cachedTokens", num(u.prompt_tokens_details?.cached_tokens));
  }
  if (t) {
    const cache = num(t.cache_n);
    const promptN = num(t.prompt_n);
    put("cachedTokens", cache);
    put("promptMs", num(t.prompt_ms));
    put("promptTokensPerSecond", promptN ? num(t.prompt_per_second) : undefined);
    put("evalMs", num(t.predicted_ms));
    put("tokensPerSecond", num(t.predicted_n) ? num(t.predicted_per_second) : undefined);
    if (out.tokensOut === undefined) put("tokensOut", num(t.predicted_n));
    if (out.tokensIn === undefined && promptN !== undefined) out.tokensIn = promptN + (cache ?? 0);
  }
  return out;
}

/**
 * Parses a Chat Completions SSE stream. `completionId`: also report the server's completion id
 * (`response_id` event; llama.cpp needs it for the reasoning control endpoint).
 */
export async function* parseOpenAIStream(body: AsyncIterable<Uint8Array>, opts: { completionId?: boolean } = {}): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  const think = createThinkSplitter();
  const decode = createTokenDecoder();
  let finish: string | undefined;
  let usage: UsageEvent | undefined;
  let done = false;
  let responseId: string | undefined;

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
    if (opts.completionId && !responseId && typeof chunk.id === "string" && chunk.id) {
      responseId = chunk.id;
      yield { type: "response_id", id: chunk.id };
    }
    const pp = chunk.prompt_progress;
    if (pp && num(pp.total) && num(pp.processed) !== undefined) {
      const ev: StreamEvent = { type: "progress", processed: pp.processed!, total: pp.total! };
      if (num(pp.cache)) ev.cached = pp.cache;
      yield ev;
    }
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    const lps = choice?.logprobs?.content;
    const tokens = lps?.length ? decode(lps) : undefined;
    if (delta) {
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) yield { type: "reasoning", delta: reasoning };
      if (delta.content) {
        const segs = think.push(delta.content);
        yield* thinkEvents(segs);
        // Answer tokens only (see parseOllamaStream).
        const aligned = tokens && segs.every((seg) => seg.kind === "text") ? alignTokens(tokens, delta.content) : undefined;
        if (aligned?.length) yield { type: "tokens", tokens: aligned };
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
    usage = mergeUsage(usage, chunk);
  };

  const check = createStreamCheck();
  for await (const bytes of body) {
    check.bytes(bytes);
    for (const msg of sse.push(bytes)) {
      check.message();
      yield* handle(msg.data);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) {
    for (const msg of sse.flush()) {
      check.message();
      yield* handle(msg.data);
    }
  }
  yield* thinkEvents(think.flush());
  // Servers that omit [DONE] still send a finish_reason; neither means the reply was cut off.
  const unfinished = check.end(done || finish !== undefined);
  if (unfinished) {
    yield unfinished;
    return;
  }
  if (usage) yield usage;
  yield { type: "done", finishReason: finish ?? "stop" };
}

export function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

export { serverRoot };

/** GET that never throws: undefined on any failure (404 on servers without the endpoint, etc.). */
async function probeUrl<T>(cfg: ProviderConfig, apiKey: string | undefined, url: string): Promise<T | undefined> {
  try {
    return await fetchJson<T>({ url, method: "GET", headers: headersFor(cfg, apiKey), timeoutMs: 5000 });
  } catch {
    return undefined;
  }
}

/** probeUrl for a path on the server root. */
const probe = <T,>(cfg: ProviderConfig, apiKey: string | undefined, path: string) => probeUrl<T>(cfg, apiKey, joinUrl(serverRoot(cfg.baseUrl), path));

interface LlamaProps {
  n_ctx?: number;
  default_generation_settings?: { n_ctx?: number };
  modalities?: { vision?: boolean };
  chat_template?: string;
}

const EFFORT_RANK = ["minimal", "low", "medium", "high", "xhigh", "max"];
const effortRank = (l: string) => (EFFORT_RANK.indexOf(l) + 1 || EFFORT_RANK.length + 1);

/**
 * Effort levels a chat template accepts, from its own guard (`reasoning_effort not in ('xhigh', 'medium',
 * 'low')`), ordered low → high. Empty when the template doesn't restrict them.
 */
export function thinkLevelsFromTemplate(template: string | undefined): string[] {
  if (typeof template !== "string") return [];
  const m = /reasoning_effort\s*(?:\|\s*\w+\s*)?(?:not\s+)?in\s*[([]([^)\]]*)[)\]]/.exec(template);
  if (!m) return [];
  const levels = [...new Set([...m[1].matchAll(/["']([\w-]+)["']/g)].map((q) => q[1].toLowerCase()))];
  return levels.sort((a, b) => effortRank(a) - effortRank(b));
}

/** Context length, vision and think levels from a llama-server /props answer. */
function propsInfo(props: LlamaProps): Partial<ModelInfo> {
  const out: Partial<ModelInfo> = {};
  const ctx = props.default_generation_settings?.n_ctx ?? props.n_ctx;
  if (typeof ctx === "number" && ctx > 0) out.contextLength = ctx;
  if (typeof props.modalities?.vision === "boolean") out.vision = props.modalities.vision;
  const levels = thinkLevelsFromTemplate(props.chat_template);
  if (levels.length) out.thinkLevels = levels;
  return out;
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

/**
 * llama-swap marks its `/models` entries (`meta.llamaswap`, `owned_by: "llama-swap"`) — checked first, as its
 * `/props` needs a model and would start one; llama.cpp answers /props; LM Studio answers its native model
 * listing; anything else is generic. Every probe is a read-only GET that never loads a model.
 */
export async function detectFlavor(cfg: ProviderConfig, apiKey?: string): Promise<ProviderFlavor> {
  if (isLlamaSwapListing(await probeUrl<unknown>(cfg, apiKey, joinUrl(cfg.baseUrl, "/models")))) return "llamaswap";
  if (isLlamaProps(await probe<LlamaProps>(cfg, apiKey, "/props"))) return "llamacpp";
  if (await lmStudioModels(cfg, apiKey)) return "lmstudio";
  return "generic";
}

/**
 * llama-swap: label from `name`; n_ctx from the listing (`meta.n_ctx`, only while loaded), else the running
 * process's `--ctx-size`; vision from the running model's own /props (upstream, ready models only — never
 * starts one). Unloaded models keep their last known context length (mergeModelLists).
 */
async function llamaSwapModels(cfg: ProviderConfig, apiKey: string | undefined, entries: SwapListEntry[]): Promise<ModelInfo[]> {
  const running = (await runningModels(cfg, apiKey, { fresh: true })) ?? new Map();
  const models: ModelInfo[] = [];
  for (const e of entries) {
    if (!e || typeof e.id !== "string" || !isChatModelId(e.id)) continue;
    const id = e.id;
    const m: ModelInfo = { id, ...guessCapabilities(id) };
    if (typeof e.name === "string" && e.name.trim() && e.name.trim() !== id) m.label = e.name.trim();
    const run = running.get(id);
    const nCtx = e.meta?.n_ctx;
    const ctx = typeof nCtx === "number" && nCtx > 0 ? nCtx : run?.cmd ? parseLaunchCmd(run.cmd).ctxSize : undefined;
    if (ctx) m.contextLength = ctx;
    if (run?.state === "ready" && listStatus(e) !== "unloaded") {
      const base = await llamaServerBase(cfg, apiKey, id);
      const props = base ? await probeUrl<LlamaProps>(cfg, apiKey, joinUrl(base, "/props")) : undefined;
      if (isLlamaProps(props)) {
        const { contextLength, ...info } = propsInfo(props!);
        Object.assign(m, info);
        if (!m.contextLength && contextLength) m.contextLength = contextLength;
      }
    }
    models.push(m);
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/** Adds what the local server knows (context length, vision, size) to the plain /models listing. */
async function enrichModels(cfg: ProviderConfig, apiKey: string | undefined, models: ModelInfo[]): Promise<ModelInfo[]> {
  if (cfg.flavor === "llamacpp") {
    const props = await probe<LlamaProps>(cfg, apiKey, "/props");
    if (!isLlamaProps(props)) return models;
    const info = propsInfo(props!);
    return models.map((m) => ({ ...m, ...info }));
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

// ---- llama.cpp reasoning control ("Answer now") -------------------------------------

/** Providers whose server answered the control endpoint with 404/400 (this session). */
const controlUnsupported = new Set<string>();

const controlKey = (cfg: Pick<ProviderConfig, "id" | "flavor">, modelId?: string) => (cfg.flavor === "llamaswap" ? `${cfg.id}|${modelId ?? ""}` : cfg.id);

/** llama.cpp (llama-swap: per model, as every model runs its own llama-server). */
export const reasoningControlSupported = (cfg: Pick<ProviderConfig, "id" | "kind" | "flavor">, modelId?: string) =>
  cfg.kind === "openai" && isLlamaServer(cfg.flavor) && !controlUnsupported.has(controlKey(cfg, modelId));

/** Test hook. */
export const __resetReasoningControl = () => controlUnsupported.clear();

/**
 * Asks llama.cpp to end the reasoning of a running completion now (`POST {root}/v1/chat/completions/control`,
 * needs `reasoning_control: true` on the request). 404/400 mark the server unsupported for the session.
 * llama-swap: through the model's upstream passthrough, only while it is running ("unsupported" otherwise).
 */
export async function endReasoning(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  completionId: string,
  model: string,
): Promise<"ok" | "unsupported" | "failed"> {
  if (!reasoningControlSupported(cfg, model)) return "unsupported";
  const base = await llamaServerBase(cfg, apiKey, model, { fresh: true });
  if (!base) return "unsupported";
  try {
    const res = await streamRequest({
      url: joinUrl(base, "/v1/chat/completions/control"),
      method: "POST",
      headers: headersFor(cfg, apiKey),
      body: JSON.stringify({ id: completionId, action: "reasoning_end", model }),
      timeoutMs: 5000,
    });
    await readAllText(res.body).catch(() => "");
    if (res.status >= 200 && res.status < 300) return "ok";
    if (res.status === 404 || res.status === 400 || res.status === 405 || res.status === 501) {
      controlUnsupported.add(controlKey(cfg, model));
      return "unsupported";
    }
    return "failed";
  } catch {
    return "failed";
  }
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
    if (cfg.flavor === "llamaswap") return llamaSwapModels(cfg, apiKey, (data.data ?? []) as SwapListEntry[]);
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
    let body = buildOpenAIBody(req, cfg.flavor);
    // llama.cpp picks a slot itself for a request without id_slot, possibly a chat's persisted one.
    if (isLlamaServer(cfg.flavor) && req.idSlot === undefined) markSlotsUnknown(cfg, req.model);
    const notices: string[] = [];
    if (body.logprobs && logprobsRejected(cfg.id, req.model)) {
      body = withoutLogprobs(body);
      notices.push(LOGPROBS_NOTICE);
    }
    let opened = await send(body);
    // Some OpenAI-compatible servers reject `stream_options`; retry once without it.
    if (!opened.ok && opened.event.type === "error" && opened.event.status === 400 && /stream_options/i.test(opened.body ?? "")) {
      const { stream_options: _dropped, ...rest } = body;
      body = rest;
      opened = await send(body);
    }
    // Servers (or models, e.g. OpenAI reasoning models) that reject logprobs: retry once without them.
    if (!opened.ok && opened.event.type === "error" && body.logprobs && isLogprobsRejection(opened.event.status, opened.body)) {
      markLogprobsRejected(cfg.id, req.model);
      body = withoutLogprobs(body);
      notices.push(LOGPROBS_NOTICE);
      opened = await send(body);
    }
    if (!opened.ok) {
      yield opened.event;
      return;
    }
    for (const message of notices) yield { type: "notice", message };
    yield* parseOpenAIStream(opened.res.body, { completionId: isLlamaServer(cfg.flavor) });
  },
};
