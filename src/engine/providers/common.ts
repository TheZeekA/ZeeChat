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

/**
 * Sends the request and hands back the body iterator, or yields a single `error` event
 * for transport failures and non-2xx statuses.
 */
export async function openStream(
  opts: StreamRequestOptions,
): Promise<{ ok: true; res: HttpResponse } | { ok: false; event: StreamEvent }> {
  let res: HttpResponse;
  try {
    res = await streamRequest(opts);
  } catch (e) {
    const err = toAppError(e);
    return { ok: false, event: { type: "error", message: err.message } };
  }
  if (res.status < 200 || res.status >= 300) {
    let body = "";
    try {
      body = await readAllText(res.body);
    } catch (e) {
      body = toAppError(e).message;
    }
    return { ok: false, event: { type: "error", status: res.status, message: errorMessageFrom(res.status, body) } };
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
