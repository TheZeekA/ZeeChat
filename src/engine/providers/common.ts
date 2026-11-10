// Helpers shared by every provider adapter.

import type { Message, ModelInfo, Part, StreamEvent } from "../types";
import { isStreamIdleError, readAllText, streamRequest, type HttpResponse, type StreamIdleError, type StreamRequestOptions } from "../http";
import { AppError, toAppError } from "../ipc";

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

/** The message of a JSON error body (`{"error":{"message":…}}` and the other common shapes), if it is one. */
export function jsonErrorMessage(text: string): string | undefined {
  try {
    const j = JSON.parse(text.trim());
    const candidates = [j?.error?.message, j?.error, j?.message, j?.detail, j?.errors?.[0]?.message];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim();
    }
  } catch {
    // not JSON
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // Out-of-range and surrogate code points make String.fromCodePoint throw.
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return m;
      return String.fromCodePoint(code);
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const plainText = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** The gist of an HTML error page (proxy/CDN pages such as Cloudflare's): its title or first heading, never CSS/JS. */
function htmlErrorText(status: number, html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  if (title) {
    // "api.example.com | 502: Bad gateway" → "Bad gateway"
    const gist = plainText(title).split(" | ").at(-1)!.replace(new RegExp(`^${status}\\s*[:-]?\\s*`), "").trim();
    if (gist) return gist;
  }
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  if (h1 && plainText(h1)) return plainText(h1);
  return plainText(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(head|style|script|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " "),
  );
}

/** Extracts a human-readable message from a provider error body. */
export function errorMessageFrom(status: number, body: string): string {
  const text = body.trim();
  const fromJson = jsonErrorMessage(text);
  if (fromJson) return fromJson;
  const snippet = (/<(!doctype|html|head|body)\b/i.test(text) ? htmlErrorText(status, text) : plainText(text)).slice(0, 300);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

/** Who we are talking to, for human-readable error messages. */
export interface ProviderCtx {
  name: string;
  baseUrl: string;
}

const CONNECT_RE = /connect|dns|resolve|refused|unreachable|timed? ?out|os error 10061|no route|network is unreachable|failed to lookup/i;

/** Plain-English reason for the common connection failures; anything else is passed through. */
function connectHint(detail: string): string {
  if (/refused|10061/i.test(detail)) return "nothing is answering at that address; is the server running?";
  if (/dns|resolve|lookup|11001|name or service not known/i.test(detail)) {
    return "that address couldn't be found; check the URL and your internet connection";
  }
  if (/timed? ?out|10060/i.test(detail)) return "the server didn't respond in time";
  if (/unreachable|no route|10051|10065/i.test(detail)) return "the network can't reach that address; check your connection";
  return detail;
}

/** Turns transport/HTTP failures into the wording spec §6 asks for. */
export function friendlyError(ctx: ProviderCtx | undefined, status: number | undefined, message: string): string {
  if (!ctx) return message;
  if (status === undefined && CONNECT_RE.test(message)) {
    const detail = message.replace(/^error sending request( for url \([^)]*\))?:?\s*/i, "").trim();
    return `Can't reach ${ctx.name} at ${ctx.baseUrl}${detail ? ` (${connectHint(detail)})` : ""}`;
  }
  if (status === 401 || status === 403) return `API key rejected by ${ctx.name}: ${message}`;
  if (status === 404 && /not found/i.test(message) && !/model/i.test(message)) {
    return `${ctx.name} at ${ctx.baseUrl} returned 404: ${message}`;
  }
  return message;
}

/**
 * How long a chat stream may go without a byte (before the status line or between chunks) before it is
 * given up. Generous because local servers can sit silent while loading a model or processing a long prompt.
 */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

export const CUT_OFF_MESSAGE = "The connection closed before the reply finished.";
export const EMPTY_REPLY_MESSAGE = "The model returned an empty reply.";

function idleMessage(ctx: ProviderCtx | undefined, err: StreamIdleError): string {
  const mins = err.idleMs / 60_000;
  const span = mins >= 1 && Number.isInteger(mins) ? `${mins} minute${mins === 1 ? "" : "s"}` : `${Math.round(err.idleMs / 1000)} seconds`;
  return `${ctx?.name ?? "The server"} sent nothing for ${span}, so ZeeChat stopped waiting.`;
}

/** Transport failures after the reply started, in plain words ("Connection to X lost mid-reply (…)"). */
function midReplyError(ctx: ProviderCtx | undefined, message: string): string {
  if (!ctx) return message;
  const detail = message.replace(/^(error decoding response body|error reading a body from connection|request or response body error)\s*:?\s*/i, "").trim();
  return `Connection to ${ctx.name} lost mid-reply${detail ? ` (${detail})` : ""}`;
}

/** Rewrites network errors thrown by a response body so they name the provider. */
function friendlyBody(body: AsyncIterable<Uint8Array>, ctx: ProviderCtx | undefined): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      const it = body[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            return await it.next();
          } catch (e) {
            const err = toAppError(e);
            if (isStreamIdleError(err)) throw new AppError("network", idleMessage(ctx, err));
            if (err.kind !== "network") throw err;
            throw new AppError("network", midReplyError(ctx, err.message));
          }
        },
        async return() {
          return (await it.return?.()) ?? { value: undefined, done: true };
        },
      };
    },
  };
}

/**
 * Tracks what a stream parser has seen so a reply that never started, or never reached the provider's
 * end marker, is reported instead of looking like a complete (possibly blank) answer. SSE parsers also
 * keep the first bytes so a bare JSON error body (no `data:` prefix) can still be surfaced.
 */
export function createStreamCheck() {
  const decoder = new TextDecoder("utf-8");
  let raw = "";
  let sawMessage = false;
  return {
    /** Raw body bytes (only kept until the first parsed message, capped). */
    bytes(chunk: Uint8Array) {
      if (!sawMessage && raw.length < 65_536) raw += decoder.decode(chunk, { stream: true });
    },
    /** A message (SSE event / NDJSON object) was parsed. */
    message() {
      sawMessage = true;
    },
    /** The error to report when the body is over, or undefined when it ended properly. */
    end(sawEnd: boolean): StreamEvent | undefined {
      if (!sawMessage) {
        const bare = jsonErrorMessage(raw + decoder.decode());
        return { type: "error", message: bare ?? EMPTY_REPLY_MESSAGE };
      }
      return sawEnd ? undefined : { type: "error", message: CUT_OFF_MESSAGE };
    },
  };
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
    res = await streamRequest({ idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS, ...opts });
  } catch (e) {
    const err = toAppError(e);
    if (err.kind === "cancelled") return { ok: false, event: { type: "error", message: "cancelled" } };
    if (isStreamIdleError(err)) return { ok: false, event: { type: "error", message: idleMessage(ctx, err) } };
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
  return { ok: true, res: { ...res, body: friendlyBody(res.body, ctx) } };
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
