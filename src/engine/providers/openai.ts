// OpenAI Chat Completions adapter. Also serves llama.cpp, LM Studio, OpenRouter, Groq,
// Mistral, DeepSeek, xAI, Together and any other OpenAI-compatible endpoint.

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, StreamEvent } from "../types";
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

export function buildOpenAIBody(req: ChatRequest): Record<string, unknown> {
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
  // OpenAI reasoning-series models reject `max_tokens` and non-default `temperature`.
  const reasoningSeries = /^(o[1-9](-|$)|gpt-5)/i.test(req.model);
  if (req.temperature !== undefined && !reasoningSeries) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) {
    if (reasoningSeries) body.max_completion_tokens = req.maxTokens;
    else body.max_tokens = req.maxTokens;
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

function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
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
    return models;
  },

  async *chat(cfg, apiKey, req, signal) {
    const ctx = { name: cfg.name, baseUrl: cfg.baseUrl };
    const send = (body: Record<string, unknown>) =>
      openStream(
        { url: joinUrl(cfg.baseUrl, "/chat/completions"), method: "POST", headers: headersFor(cfg, apiKey), body: JSON.stringify(body), signal },
        ctx,
      );
    const body = buildOpenAIBody(req);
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
