// Ollama native API adapter (/api/chat NDJSON streaming, /api/tags + /api/show for models).

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, StreamEvent, UsageEvent } from "../types";
import { alignTokens, createTokenDecoder, isLogprobsRejection, LOGPROBS_NOTICE, logprobsRejected, markLogprobsRejected, TOP_LOGPROBS, withoutLogprobs, type RawLogprob } from "../logprobs";
import { createNdjsonParser } from "../ndjson";
import { createThinkSplitter, thinkEvents } from "../think";
import { createStreamCheck, fetchJson, imagesOf, joinUrl, openStream, textOf, toolCallsOf, toolResultsOf } from "./common";

export function buildOllamaBody(req: ChatRequest): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (req.system) messages.push({ role: "system", content: req.system });

  for (const m of req.messages) {
    if (m.role === "system") {
      messages.push({ role: "system", content: textOf(m) });
    } else if (m.role === "user") {
      const msg: Record<string, unknown> = { role: "user", content: textOf(m) };
      const images = imagesOf(m);
      if (images.length) msg.images = images.map((i) => i.data);
      messages.push(msg);
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = { role: "assistant", content: textOf(m) };
      const calls = toolCallsOf(m);
      if (calls.length) {
        msg.tool_calls = calls.map((c) => ({ function: { name: c.name, arguments: c.args ?? {} } }));
      }
      if (msg.content || calls.length) messages.push(msg);
    } else if (m.role === "tool") {
      for (const r of toolResultsOf(m)) {
        messages.push({ role: "tool", content: r.content, tool_name: r.name });
      }
    }
  }
  // A trailing assistant message is continued, not answered (the template leaves the turn open).
  if (req.prefill) messages.push({ role: "assistant", content: req.prefill });

  const body: Record<string, unknown> = { model: req.model, stream: true, messages };
  // Ollama has no tool_choice: a tools-disabled request leaves the definitions out (history stays as is).
  if (req.tools?.length && req.toolChoice !== "none") {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
  const options: Record<string, unknown> = {};
  const opt = (key: string, v: unknown) => {
    if (v !== undefined) options[key] = v;
  };
  opt("num_ctx", req.numCtx);
  opt("temperature", req.temperature);
  opt("top_p", req.topP);
  opt("top_k", req.topK);
  opt("min_p", req.minP);
  opt("repeat_penalty", req.repeatPenalty);
  opt("repeat_last_n", req.repeatLastN);
  opt("presence_penalty", req.presencePenalty);
  opt("frequency_penalty", req.frequencyPenalty);
  opt("seed", req.seed);
  if (req.stop?.length) options.stop = req.stop;
  opt("num_predict", req.maxTokens);
  if (Object.keys(options).length) body.options = options;
  if (req.reasoning !== undefined) body.think = req.reasoning;
  if (req.keepAlive !== undefined && req.keepAlive.trim() !== "") body.keep_alive = keepAliveValue(req.keepAlive);
  if (req.responseFormat) body.format = req.responseFormat.type === "json" ? "json" : req.responseFormat.schema;
  if (req.logprobs) {
    body.logprobs = true;
    body.top_logprobs = TOP_LOGPROBS;
  }
  return body;
}

/** Ollama parses string keep_alive as a Go duration ("5m"); bare numbers must be sent as seconds. */
export function keepAliveValue(v: string): string | number {
  const t = v.trim();
  return /^-?\d+$/.test(t) ? Number(t) : t;
}

interface OllamaChunk {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  eval_duration?: number; // nanoseconds
  prompt_eval_duration?: number; // nanoseconds
  /** Newer Ollama: prompt tokens reused from the cache (not counted in prompt_eval_count). */
  prompt_eval_cached_count?: number;
  load_duration?: number; // nanoseconds
  total_duration?: number; // nanoseconds
  /** With `logprobs: true`: the tokens generated in this chunk. */
  logprobs?: RawLogprob[] | null;
  error?: string;
}

const nsToMs = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v / 1e6) : undefined);

/**
 * Usage + timings from the final chunk. Ollama's prompt_eval_count counts only the tokens it evaluated, not
 * the cached prefix, so when the cached count is reported tokensIn becomes the full prompt (exact calibration).
 */
export function ollamaUsage(chunk: OllamaChunk): UsageEvent | undefined {
  if (chunk.prompt_eval_count === undefined && chunk.eval_count === undefined) return undefined;
  const usage: UsageEvent = { type: "usage", tokensIn: chunk.prompt_eval_count, tokensOut: chunk.eval_count };
  const cached = chunk.prompt_eval_cached_count;
  if (typeof cached === "number" && cached > 0) {
    usage.cachedTokens = cached;
    usage.tokensIn = (chunk.prompt_eval_count ?? 0) + cached;
  }
  const evalMs = nsToMs(chunk.eval_duration);
  if (evalMs) usage.evalMs = evalMs;
  const promptMs = nsToMs(chunk.prompt_eval_duration);
  if (promptMs) {
    usage.promptMs = promptMs;
    if (chunk.prompt_eval_count) usage.promptTokensPerSecond = Math.round((chunk.prompt_eval_count / (promptMs / 1000)) * 10) / 10;
  }
  const loadMs = nsToMs(chunk.load_duration);
  if (loadMs) usage.loadMs = loadMs;
  const totalMs = nsToMs(chunk.total_duration);
  if (totalMs) usage.totalMs = totalMs;
  return usage;
}

export async function* parseOllamaStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const ndjson = createNdjsonParser();
  const think = createThinkSplitter();
  const decode = createTokenDecoder();
  let toolIndex = 0;
  let sawToolCall = false;
  let usage: StreamEvent | undefined;
  let finish: string | undefined;
  let stop = false;

  const handle = function* (raw: unknown): Generator<StreamEvent> {
    const chunk = raw as OllamaChunk;
    if (chunk.error) {
      yield { type: "error", message: chunk.error };
      stop = true;
      return;
    }
    const m = chunk.message;
    // Decode every chunk's tokens (thinking ones too) so split UTF-8 characters stay in step.
    const tokens = chunk.logprobs?.length ? decode(chunk.logprobs) : undefined;
    if (m?.thinking) yield { type: "reasoning", delta: m.thinking };
    if (m?.content) {
      const segs = think.push(m.content);
      yield* thinkEvents(segs);
      // Only answer tokens are kept: skip chunks whose content was (partly) reasoning, and when a chunk's
      // tokens also cover its thinking, keep the ones that spell the content.
      const aligned = tokens && segs.every((seg) => seg.kind === "text") ? alignTokens(tokens, m.content) : undefined;
      if (aligned?.length) yield { type: "tokens", tokens: aligned };
    }
    for (const tc of m?.tool_calls ?? []) {
      sawToolCall = true;
      const args = tc.function?.arguments;
      yield {
        type: "tool_call",
        index: toolIndex,
        id: `ollama_${toolIndex}`,
        name: tc.function?.name ?? "",
        argsDelta: typeof args === "string" ? args : JSON.stringify(args ?? {}),
      };
      toolIndex++;
    }
    if (chunk.done) {
      finish = chunk.done_reason;
      usage = ollamaUsage(chunk);
    }
  };

  const check = createStreamCheck();
  let sawDone = false;
  for await (const bytes of body) {
    for (const obj of ndjson.push(bytes)) {
      check.message();
      if ((obj as OllamaChunk)?.done) sawDone = true;
      yield* handle(obj);
      if (stop) return;
    }
  }
  for (const obj of ndjson.flush()) {
    check.message();
    if ((obj as OllamaChunk)?.done) sawDone = true;
    yield* handle(obj);
    if (stop) return;
  }
  yield* thinkEvents(think.flush());
  const unfinished = check.end(sawDone);
  if (unfinished) {
    yield unfinished;
    return;
  }
  if (usage) yield usage;
  yield { type: "done", finishReason: sawToolCall ? "tool_calls" : (finish ?? "stop") };
}

function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

interface ShowResponse {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  /** Newer Ollama: effort levels for models whose think accepts strings (gpt-oss). */
  thinking?: { values?: unknown[]; default?: unknown };
}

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

export const ollamaAdapter: ProviderAdapter = {
  kind: "ollama",

  async listModels(cfg, apiKey) {
    const tags = await fetchJson<{ models?: Array<{ name: string; size?: number }> }>({
      url: joinUrl(cfg.baseUrl, "/api/tags"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15000,
    });
    const sizes = new Map((tags.models ?? []).map((m) => [m.name, m.size]));
    const names = [...sizes.keys()].sort();
    const listed = await mapLimit(names, 4, async (id): Promise<ModelInfo | undefined> => {
      const size = sizes.get(id);
      const withSize = (m: ModelInfo): ModelInfo => (typeof size === "number" && size > 0 ? { ...m, sizeBytes: size } : m);
      try {
        const show = await fetchJson<ShowResponse>({
          url: joinUrl(cfg.baseUrl, "/api/show"),
          method: "POST",
          headers: headersFor(cfg, apiKey),
          body: JSON.stringify({ model: id }),
          timeoutMs: 15000,
        });
        const caps = show.capabilities ?? [];
        // Embedding-only models (nomic-embed-text…) can't chat; knowledge bases list them separately.
        if (caps.includes("embedding") && !caps.includes("completion")) return undefined;
        const info = show.model_info ?? {};
        const arch = info["general.architecture"];
        const ctx = typeof arch === "string" ? info[`${arch}.context_length`] : undefined;
        const model: ModelInfo = {
          id,
          vision: caps.includes("vision"),
          tools: caps.includes("tools"),
          reasoning: caps.includes("thinking"),
        };
        if (typeof ctx === "number") model.contextLength = ctx;
        const levels = (show.thinking?.values ?? []).filter((v): v is string => typeof v === "string" && v !== "");
        if (levels.length) {
          model.thinkLevels = levels;
          model.reasoning = true;
        }
        return withSize(model);
      } catch {
        return withSize({ id });
      }
    });
    return listed.filter((m): m is ModelInfo => !!m);
  },

  async *chat(cfg, apiKey, req, signal) {
    const ctx = { name: cfg.name, baseUrl: cfg.baseUrl };
    const send = (body: Record<string, unknown>) =>
      openStream({ url: joinUrl(cfg.baseUrl, "/api/chat"), method: "POST", headers: headersFor(cfg, apiKey), body: JSON.stringify(body), signal }, ctx);
    let body = buildOllamaBody(req);
    const notices: string[] = [];
    if (body.logprobs && logprobsRejected(cfg.id, req.model)) {
      body = withoutLogprobs(body);
      notices.push(LOGPROBS_NOTICE);
    }
    let opened = await send(body);
    // Belt and braces: a model we thought could think but can't → retry without `think`.
    if (!opened.ok && opened.event.type === "error" && opened.event.status === 400 && body.think !== undefined && /does not support thinking/i.test(opened.body ?? "")) {
      const { think: _dropped, ...rest } = body;
      body = rest;
      opened = await send(body);
    }
    // Older Ollama (or a proxy) rejecting the logprobs fields: retry once without them.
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
    yield* parseOllamaStream(opened.res.body);
  },
};
