// Helpers shared by every provider adapter.

import type { Message, ModelInfo, Part, StreamEvent } from "../types";
import { readAllText, streamRequest, type HttpResponse, type StreamRequestOptions } from "../http";
import { toAppError } from "../ipc";

/** Renders a file part the way every provider receives it: as tagged text. */
export const fileAsText = (p: Extract<Part, { type: "file" }>) =>
  `<file name="${p.name}">\n${p.text}\n</file>`;

/** Joins the textual content of a message (text + inlined files) in order. */
export function textOf(m: Message): string {
  const chunks: string[] = [];
  for (const p of m.parts) {
    if (p.type === "text") chunks.push(p.text);
    else if (p.type === "file") chunks.push(fileAsText(p));
  }
  return chunks.join("\n\n");
}

export const imagesOf = (m: Message) => m.parts.filter((p): p is Extract<Part, { type: "image" }> => p.type === "image");
export const toolCallsOf = (m: Message) =>
  m.parts.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
export const toolResultsOf = (m: Message) =>
  m.parts.filter((p): p is Extract<Part, { type: "tool_result" }> => p.type === "tool_result");

export const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}${path}`;

/** Server root for native (non-/v1) endpoints: base URL without a trailing `/v1`. */
export const serverRoot = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");

/** Extracts a human-readable message from a provider error body. */
export function errorMessageFrom(status: number, body: string): string {
  const text = body.trim();
  try {
    const j = JSON.parse(text);
    const candidates = [j?.error?.message, j?.error, j?.message, j?.detail, j?.errors?.[0]?.message];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim();
    }
  } catch {
    // not JSON
  }
  const snippet = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

/** Who we are talking to, for human-readable error messages. */
export interface ProviderCtx {
  name: string;
  baseUrl: string;
}

const CONNECT_RE = /connect|dns|resolve|refused|unreachable|timed? ?out|os error 10061|no route|network is unreachable|failed to lookup/i;

/** Turns transport/HTTP failures into the wording spec §6 asks for. */
export function friendlyError(ctx: ProviderCtx | undefined, status: number | undefined, message: string): string {
  if (!ctx) return message;
  if (status === undefined && CONNECT_RE.test(message)) {
    const detail = message.replace(/^error sending request( for url \([^)]*\))?:?\s*/i, "").trim();
    return `Can't reach ${ctx.name} at ${ctx.baseUrl}${detail ? ` (${detail})` : ""}`;
  }
  if (status === 401 || status === 403) return `API key rejected by ${ctx.name}: ${message}`;
  if (status === 404 && /not found/i.test(message) && !/model/i.test(message)) {
    return `${ctx.name} at ${ctx.baseUrl} returned 404: ${message}`;
  }
  return message;
}

export type Opened = { ok: true; res: HttpResponse } | { ok: false; event: StreamEvent; body?: string };

/**
 * Sends the request and hands back the body iterator, or yields a single `error` event
 * for transport failures and non-2xx statuses (the raw error body is returned too so
 * adapters can decide to retry with a different request shape).
 */
export async function openStream(opts: StreamRequestOptions, ctx?: ProviderCtx): Promise<Opened> {
  let res: HttpResponse;
  try {
    res = await streamRequest(opts);
  } catch (e) {
    const err = toAppError(e);
    if (err.kind === "cancelled") return { ok: false, event: { type: "error", message: "cancelled" } };
    return { ok: false, event: { type: "error", message: friendlyError(ctx, undefined, err.message) } };
  }
  if (res.status < 200 || res.status >= 300) {
    let body = "";
    try {
      body = await readAllText(res.body);
    } catch (e) {
      body = toAppError(e).message;
    }
    const message = errorMessageFrom(res.status, body);
    return { ok: false, event: { type: "error", status: res.status, message: friendlyError(ctx, res.status, message) }, body };
  }
  return { ok: true, res };
}

/** Plain (non-streaming) JSON request used for model listing. */
export async function fetchJson<T>(opts: StreamRequestOptions): Promise<T> {
  const res = await streamRequest(opts);
  const text = await readAllText(res.body);
  if (res.status < 200 || res.status >= 300) {
    throw Object.assign(new Error(errorMessageFrom(res.status, text)), {
      kind: res.status === 401 || res.status === 403 ? "auth" : "network",
      status: res.status,
    });
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw Object.assign(new Error(`Unexpected non-JSON response (${text.slice(0, 80)}…)`), { kind: "parse" });
  }
}

const VISION_RE = /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|^o[134]\b|vision|llava|gemma-?3|qwen.*vl|pixtral|claude|gemini|minicpm-v|moondream|bakllava/i;
const NO_TOOLS_RE = /embed|whisper|tts|dall-e|moderation|rerank|-instruct-1|davinci|babbage|realtime|transcribe|image/i;

/** Heuristic capability flags for providers that don't expose them. */
export function guessCapabilities(id: string): Pick<ModelInfo, "vision" | "tools"> {
  return { vision: VISION_RE.test(id), tools: !NO_TOOLS_RE.test(id) };
}

export const isChatModelId = (id: string) => !NO_TOOLS_RE.test(id);
