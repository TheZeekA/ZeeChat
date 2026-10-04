// Anthropic Messages API adapter (SSE streaming, tool use, extended thinking).

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, StreamEvent } from "../types";
import { createSseParser } from "../sse";
import { fetchJson, fileAsText, joinUrl, openStream } from "./common";

const API_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;

type Block = Record<string, unknown>;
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
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.topK !== undefined) body.top_k = req.topK;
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

  for await (const bytes of body) {
    for (const msg of sse.push(bytes)) {
      yield* handle(msg.data);
      if (stop) break;
    }
    if (stop) break;
  }
  if (!stop) for (const msg of sse.flush()) yield* handle(msg.data);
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
    const data = await fetchJson<{ data?: Array<{ id: string; display_name?: string }> }>({
      url: joinUrl(cfg.baseUrl, "/v1/models?limit=100"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15000,
    });
    return (data.data ?? []).map((m): ModelInfo => ({
      id: m.id,
      ...(m.display_name ? { label: m.display_name } : {}),
      vision: true,
      tools: true,
    }));
  },

  async *chat(cfg, apiKey, req, signal) {
    const opened = await openStream(
      {
        url: joinUrl(cfg.baseUrl, "/v1/messages"),
        method: "POST",
        headers: headersFor(cfg, apiKey),
        body: JSON.stringify(buildAnthropicBody(req)),
        signal,
      },
      { name: cfg.name, baseUrl: cfg.baseUrl },
    );
    if (!opened.ok) {
      yield opened.event;
      return;
    }
    yield* parseAnthropicStream(opened.res.body);
  },
};
