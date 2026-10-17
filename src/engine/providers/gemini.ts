// Google Gemini API adapter (streamGenerateContent over SSE, function calling, thoughts).

import type { ChatRequest, ModelInfo, ProviderAdapter, ProviderConfig, StreamEvent } from "../types";
import { createSseParser } from "../sse";
import { createStreamCheck, fetchJson, fileAsText, joinUrl, openStream } from "./common";

type GPart = Record<string, unknown>;
interface GContent {
  role: "user" | "model";
  parts: GPart[];
}

/** Gemini rejects several JSON-Schema keywords; strip them recursively. */
const UNSUPPORTED_SCHEMA_KEYS = new Set(["additionalProperties", "default", "$schema", "examples", "const", "title"]);
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (schema && typeof schema === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
      if (UNSUPPORTED_SCHEMA_KEYS.has(k)) continue;
      out[k] = sanitizeSchema(v);
    }
    return out;
  }
  return schema;
}

/**
 * Placeholder Google documents for function calls that have no real thought signature (history from before
 * signatures were kept, or calls made by another model): https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

export const JSON_TOOLS_NOTICE = "Tools were turned off for this reply: Gemini can't combine JSON output mode with function calling.";

/** Gemini rejects JSON output mode together with function declarations: the explicitly chosen JSON mode wins. */
export const dropsToolsForJson = (req: ChatRequest) => !!req.responseFormat && !!req.tools?.length;

export function buildGeminiBody(req: ChatRequest): Record<string, unknown> {
  const contents: GContent[] = [];
  const push = (role: GContent["role"], parts: GPart[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  const systemParts: string[] = [];
  if (req.system) systemParts.push(req.system);

  // functionResponse needs the function name; look it up from the call id.
  const callNames = new Map<string, string>();
  // Gemini 3 requires the thought signature it returned on the first function call of each model step. Calls stored
  // without one (older chats, other providers, compare runs) get Google's documented placeholder instead.
  let modelStepNeedsSignature = true;

  for (const m of req.messages) {
    if (m.role === "system") {
      const t = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      if (t) systemParts.push(t);
      continue;
    }
    const parts: GPart[] = [];
    if (m.role === "assistant") modelStepNeedsSignature = true;
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          if (p.text) parts.push(m.role === "assistant" && p.signature ? { text: p.text, thoughtSignature: p.signature } : { text: p.text });
          break;
        case "file":
          parts.push({ text: fileAsText(p) });
          break;
        case "image":
          parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
          break;
        case "tool_call":
          callNames.set(p.id, p.name);
          {
            const part: GPart = { functionCall: { name: p.name, args: p.args ?? {} } };
            const signature = p.signature ?? (modelStepNeedsSignature ? SKIP_SIGNATURE : undefined);
            if (signature) part.thoughtSignature = signature;
            modelStepNeedsSignature = false;
            parts.push(part);
          }
          break;
        case "tool_result":
          parts.push({
            functionResponse: {
              name: p.name || callNames.get(p.toolCallId) || "tool",
              response: p.isError ? { error: p.content } : { result: p.content },
            },
          });
          break;
        case "reasoning":
          break;
      }
    }
    push(m.role === "assistant" ? "model" : "user", parts);
  }
  // A final model turn is continued (best effort: Gemini has no documented prefill).
  if (req.prefill) push("model", [{ text: req.prefill }]);

  const body: Record<string, unknown> = {};
  if (systemParts.length) body.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  body.contents = contents;
  if (req.tools?.length && !dropsToolsForJson(req)) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeSchema(t.parameters),
        })),
      },
    ];
    if (req.toolChoice === "none") body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
  }
  const gen: Record<string, unknown> = {};
  if (req.temperature !== undefined) gen.temperature = req.temperature;
  if (req.maxTokens !== undefined) gen.maxOutputTokens = req.maxTokens;
  if (req.topP !== undefined) gen.topP = req.topP;
  if (req.topK !== undefined) gen.topK = req.topK;
  if (req.presencePenalty !== undefined) gen.presencePenalty = req.presencePenalty;
  if (req.frequencyPenalty !== undefined) gen.frequencyPenalty = req.frequencyPenalty;
  if (req.seed !== undefined) gen.seed = req.seed;
  if (req.reasoningBudget !== undefined) gen.thinkingConfig = { thinkingBudget: req.reasoningBudget };
  if (req.stop?.length) gen.stopSequences = req.stop;
  if (req.responseFormat) {
    gen.responseMimeType = "application/json";
    if (req.responseFormat.type === "json_schema") gen.responseSchema = sanitizeSchema(req.responseFormat.schema);
  }
  if (Object.keys(gen).length) body.generationConfig = gen;
  return body;
}

interface GeminiChunk {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { name?: string; args?: unknown } }>;
    };
    finishReason?: string;
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
}

const FINISH_MAP: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
};

export async function* parseGeminiStream(body: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const sse = createSseParser();
  let toolIndex = 0;
  let sawToolCall = false;
  let finish: string | undefined;
  let usage: StreamEvent | undefined;
  let stop = false;

  const handle = function* (data: string): Generator<StreamEvent> {
    let chunk: GeminiChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.error) {
      yield { type: "error", message: chunk.error.message ?? "Gemini error" };
      stop = true;
      return;
    }
    if (chunk.promptFeedback?.blockReason) {
      yield { type: "error", message: `Request blocked by Gemini: ${chunk.promptFeedback.blockReason}` };
      stop = true;
      return;
    }
    const cand = chunk.candidates?.[0];
    for (const p of cand?.content?.parts ?? []) {
      if (p.functionCall) {
        sawToolCall = true;
        const ev: StreamEvent = {
          type: "tool_call",
          index: toolIndex,
          id: `gemini_${toolIndex}`,
          name: p.functionCall.name ?? "",
          argsDelta: JSON.stringify(p.functionCall.args ?? {}),
        };
        if (p.thoughtSignature) ev.signature = p.thoughtSignature;
        yield ev;
        toolIndex++;
      } else if (p.thought) {
        if (p.text) yield { type: "reasoning", delta: p.text };
      } else if (p.text || p.thoughtSignature) {
        // A signature can also arrive on the answer text, sometimes on a final part with empty text.
        yield p.thoughtSignature ? { type: "text", delta: p.text ?? "", signature: p.thoughtSignature } : { type: "text", delta: p.text! };
      }
    }
    if (cand?.finishReason) finish = FINISH_MAP[cand.finishReason] ?? cand.finishReason.toLowerCase();
    if (chunk.usageMetadata) {
      usage = {
        type: "usage",
        tokensIn: chunk.usageMetadata.promptTokenCount,
        tokensOut: chunk.usageMetadata.candidatesTokenCount,
      };
    }
  };

  const check = createStreamCheck();
  for await (const bytes of body) {
    check.bytes(bytes);
    for (const msg of sse.push(bytes)) {
      check.message();
      yield* handle(msg.data);
      if (stop) return;
    }
  }
  for (const msg of sse.flush()) {
    check.message();
    yield* handle(msg.data);
    if (stop) return;
  }
  // Gemini ends every complete reply with a finishReason.
  const unfinished = check.end(finish !== undefined);
  if (unfinished) {
    yield unfinished;
    return;
  }
  if (usage) yield usage;
  yield { type: "done", finishReason: sawToolCall ? "tool_calls" : (finish ?? "stop") };
}

function headersFor(cfg: ProviderConfig, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h["x-goog-api-key"] = apiKey;
  return h;
}

export const geminiAdapter: ProviderAdapter = {
  kind: "gemini",

  async listModels(cfg, apiKey) {
    const data = await fetchJson<{
      models?: Array<{ name: string; displayName?: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number }>;
    }>({
      url: joinUrl(cfg.baseUrl, "/v1beta/models?pageSize=200"),
      method: "GET",
      headers: headersFor(cfg, apiKey),
      timeoutMs: 15000,
    });
    return (data.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
      .map((m): ModelInfo => {
        const info: ModelInfo = { id: m.name.replace(/^models\//, ""), vision: true, tools: true };
        if (m.displayName) info.label = m.displayName;
        if (typeof m.inputTokenLimit === "number") info.contextLength = m.inputTokenLimit;
        return info;
      });
  },

  async *chat(cfg, apiKey, req, signal) {
    const opened = await openStream(
      {
        url: joinUrl(cfg.baseUrl, `/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`),
        method: "POST",
        headers: headersFor(cfg, apiKey),
        body: JSON.stringify(buildGeminiBody(req)),
        signal,
      },
      { name: cfg.name, baseUrl: cfg.baseUrl },
    );
    if (!opened.ok) {
      yield opened.event;
      return;
    }
    if (dropsToolsForJson(req)) yield { type: "notice", message: JSON_TOOLS_NOTICE };
    yield* parseGeminiStream(opened.res.body);
  },
};
