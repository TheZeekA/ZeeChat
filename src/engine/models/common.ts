// HTTP helpers for the model managers (all traffic still goes through the Rust stream_request).

import { readAllText, streamRequest } from "../http";
import { errorMessageFrom, fetchJson, joinUrl } from "../providers/common";
import type { ProviderConfig } from "../types";

export function headersFor(cfg: Pick<ProviderConfig, "headers">, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

export interface Endpoint {
  /** Base the paths are joined to (Ollama base URL, or the server root of an OpenAI-compatible one). */
  root: string;
  headers: Record<string, string>;
}

export const getJson = <T>(ep: Endpoint, path: string, timeoutMs = 10000) =>
  fetchJson<T>({ url: joinUrl(ep.root, path), method: "GET", headers: ep.headers, timeoutMs });

export const postJson = <T>(ep: Endpoint, path: string, body: unknown, timeoutMs = 120000) =>
  fetchJson<T>({ url: joinUrl(ep.root, path), method: "POST", headers: ep.headers, body: JSON.stringify(body), timeoutMs });

/** GET that never throws: undefined on 404, connection errors, non-JSON… (feature detection). */
export async function tryGetJson<T>(ep: Endpoint, path: string): Promise<T | undefined> {
  try {
    return await getJson<T>(ep, path, 5000);
  } catch {
    return undefined;
  }
}

/** Request whose response body doesn't matter (Ollama delete/copy answer 200 with an empty body). */
export async function send(ep: Endpoint, method: string, path: string, body?: unknown, timeoutMs = 120000): Promise<void> {
  const res = await streamRequest({
    url: joinUrl(ep.root, path),
    method,
    headers: ep.headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs,
  });
  const text = await readAllText(res.body);
  if (res.status < 200 || res.status >= 300) throw new Error(errorMessageFrom(res.status, text));
}

export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
