// Anthropic Messages API adapter (SSE streaming, tool use, extended thinking).

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, StreamEvent } from "../types";
import { createSseParser } from "../sse";
import { createStreamCheck, fetchJson, fileAsText, joinUrl, openStream } from "./common";

const API_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;

type Block = Record<string, unknown>;

/** Family and version of a Claude model id (`claude-opus-4-6`, `claude-sonnet-4-20250514`, `claude-fable-5`…). */
function claudeVersion(modelId: string): { family: string; version: number } | undefined {
  const id = modelId.toLowerCase();
  // Pre-4 ids put the version first: claude-3-5-sonnet-…, claude-3-opus-…, claude-2.1, claude-instant-1.2.
  const legacy = /claude-(instant-)?(\d)(?:[-.](\d))?(?!\d)/.exec(id);
  if (legacy && Number(legacy[2]) <= 3) return { family: "legacy", version: Number(legacy[2]) + Number(legacy[3] ?? 0) / 10 };
  const m = /claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d{1,2}))?(?!\d)/.exec(id);
  if (!m) return undefined;
  return { family: m[1], version: Number(m[2]) + Number(m[3] ?? 0) / 10 };
}

/**
 * Whether the model accepts a trailing assistant message (prefill / continue). Claude models from 4.6 on
 * reject it with a 400; unknown ids are assumed to be new ones.
 */
export function anthropicPrefillSupported(modelId: string): boolean {
  const v = claudeVersion(modelId);
  return !!v && v.family !== "fable" && v.version < 4.6;
}

/** Models that reject temperature / top_p / top_k (Opus 4.7+, Sonnet 5+, Fable). */
export function anthropicRejectsSampling(modelId: string): boolean {
  const v = claudeVersion(modelId);
  if (!v) return false;
  return v.family === "fable" || (v.family === "opus" && v.version >= 4.7) || (v.family !== "legacy" && v.version >= 5);
}

const SAMPLING_KEYS = ["temperature", "top_p", "top_k"] as const;
const withoutSampling = (body: Record<string, unknown>) => {
  const out = { ...body };
  for (const k of SAMPLING_KEYS) delete out[k];
  return out;
};

interface AnthropicMessage {
  role: "user" | "assistant";
  content: Block[];
}

export function buildAnthropicBody(req: ChatRequest): Record<string, unknown> {
  const messages: AnthropicMessage[] = [];
  const push = (role: AnthropicMessage["role"], blocks: Block[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };

  const systemParts: string[] = [];
  if (req.system) systemParts.push(req.system);

  for (const m of req.messages) {
    if (m.role === "system") {
      const t = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      if (t) systemParts.push(t);
      continue;
    }
    const blocks: Block[] = [];
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          if (p.text) blocks.push({ type: "text", text: p.text });
          break;
        case "file":
          blocks.push({ type: "text", text: fileAsText(p) });
          break;
        case "image":
          blocks.push({ type: "image", source: { type: "base64", media_type: p.mime, data: p.data } });
          break;
        case "tool_call":
          blocks.push({ type: "tool_use", id: p.id, name: p.name, input: p.args ?? {} });
          break;
        case "tool_result":
          blocks.push({
            type: "tool_result",
            tool_use_id: p.toolCallId,
            content: p.content,
            ...(p.isError ? { is_error: true } : {}),
          });
          break;
        case "reasoning":
          // Prior-turn thinking is not resent (signatures are not stored).
          break;
      }
    }
    push(m.role === "assistant" ? "assistant" : "user", blocks);
  }
  // Native prefill: the reply continues a final assistant turn (which must not end in whitespace).
  const prefill = req.prefill?.trimEnd();
  if (prefill) push("assistant", [{ type: "text", text: prefill }]);

  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    messages,
  };
  if (systemParts.length) body.system = systemParts.join("\n\n");
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (req.toolChoice === "none") body.tool_choice = { type: "none" };
  }
  if (!anthropicRejectsSampling(req.model)) {
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.topK !== undefined) body.top_k = req.topK;
  }
  if (req.stop?.length) body.stop_sequences = req.stop;
  return body;
}

interface AnthropicEvent {
  type: string;
  index?: number;
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
  content_block?: { type: string; id?: string; name?: string };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string;
  };
  usage?: { output_tokens?: number; input_tokens?: number };
  error?: { message?: string; type?: string };
}

export async function* parseAnthropicStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  const blockTypes = new Map<number, string>();
  let stopReason: string | undefined;
  let stop = false;

  const handle = function* (data: string): Generator<StreamEvent> {
    let ev: AnthropicEvent;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    switch (ev.type) {
      case "message_start": {
        const u = ev.message?.usage;
        if (u?.input_tokens !== undefined) yield { type: "usage", tokensIn: u.input_tokens };
        break;
      }
      case "content_block_start": {
        const idx = ev.index ?? 0;
        const cb = ev.content_block;
        if (!cb) break;
        blockTypes.set(idx, cb.type);
        if (cb.type === "tool_use") {
          yield { type: "tool_call", index: idx, id: cb.id ?? "", name: cb.name ?? "", argsDelta: "" };
        }
        break;
      }
      case "content_block_delta": {
        const idx = ev.index ?? 0;
        const d = ev.delta;
        if (!d) break;
        if (d.type === "text_delta" && d.text) yield { type: "text", delta: d.text };
        else if (d.type === "thinking_delta" && d.thinking) yield { type: "reasoning", delta: d.thinking };
        else if (d.type === "input_json_delta") yield { type: "tool_call", index: idx, argsDelta: d.partial_json ?? "" };
        break;
      }
      case "message_delta": {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.usage?.output_tokens !== undefined) yield { type: "usage", tokensOut: ev.usage.output_tokens };
        break;
      }
      case "message_stop":
        stop = true;
        break;
      case "error":
        yield { type: "error", message: ev.error?.message ?? "Anthropic error" };
        stop = true;
        break;
      default:
        break; // ping, content_block_stop, unknown
    }
  };

  const check = createStreamCheck();
  for await (const bytes of body) {
    check.bytes(bytes);
    for (const msg of sse.push(bytes)) {
      check.message();
      yield* handle(msg.data);
      if (stop) break;
    }
    if (stop) break;
  }
  if (!stop) {
    for (const msg of sse.flush()) {
      check.message();
      yield* handle(msg.data);
    }
  }
  const unfinished = check.end(stop || stopReason !== undefined);
  if (unfinished) {
    yield unfinished;
    return;
  }
  yield { type: "done", finishReason: stopReason ?? "end_turn" };
}

function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": API_VERSION,
    ...(cfg.headers ?? {}),
  };
  if (apiKey) h["x-api-key"] = apiKey;
  return h;
}

export const anthropicAdapter: ProviderAdapter = {
  kind: "anthropic",

  async listModels(cfg, apiKey) {
    const data = await fetchJson<{ data?: Array<{ id: string; display_name?: string; max_input_tokens?: number }> }>({
      url: joinUrl(cfg.baseUrl, "/v1/models?limit=100"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15000,
    });
    // max_input_tokens gives the context window; without it, knowledge excerpts fall back to a 4k budget.
    return (data.data ?? []).map((m): ModelInfo => ({
      id: m.id,
      ...(m.display_name ? { label: m.display_name } : {}),
      vision: true,
      tools: true,
      ...(typeof m.max_input_tokens === "number" && m.max_input_tokens > 0 ? { contextLength: m.max_input_tokens } : {}),
    }));
  },

  async *chat(cfg, apiKey, req, signal) {
    const send = (body: Record<string, unknown>) =>
      openStream(
        { url: joinUrl(cfg.baseUrl, "/v1/messages"), method: "POST", headers: headersFor(cfg, apiKey), body: JSON.stringify(body), signal },
        { name: cfg.name, baseUrl: cfg.baseUrl },
      );
    const body = buildAnthropicBody(req);
    let opened = await send(body);
    // A model that rejects sampling params (newer than the id table knows): retry once without them.
    const sampling = SAMPLING_KEYS.some((k) => body[k] !== undefined);
    if (!opened.ok && sampling && opened.event.type === "error" && opened.event.status === 400 && /temperature|top_p|top_k/i.test(opened.body ?? "")) {
      opened = await send(withoutSampling(body));
    }
    if (!opened.ok) {
      yield opened.event;
      return;
    }
    yield* parseAnthropicStream(opened.res.body);
  },
};
