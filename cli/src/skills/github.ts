// Reading GitHub for skills (spec calls 1, 8, 12): the skill index (Task 7) and skill downloads
// (Task 8). Only three origins can be reached: api.github.com, raw.githubusercontent.com and
// codeload.github.com. Every request goes through the host's HTTP path (`stream_request`, the one
// providers use, so proxies and TLS behave the same); tests inject the transport.
//
// Requests carry `Accept`, a generic `User-Agent: ZeeChat` (nothing about the user) and, only when a
// token is configured and the URL is api.github.com, `Authorization: Bearer <token>` (never to
// raw.githubusercontent.com or codeload.github.com). The token never appears in an error: every
// message that leaves here has it masked.

import { streamRequest } from "../../../src/engine/http";

export const GITHUB_ORIGINS = ["https://api.github.com/", "https://raw.githubusercontent.com/", "https://codeload.github.com/"] as const;
export const USER_AGENT = "ZeeChat";
export const API_ACCEPT = "application/vnd.github+json";

export interface GitHubResponse {
  status: number;
  /** Response headers, names lower-case. */
  headers: Record<string, string>;
  body: Uint8Array;
  /** The body went past `maxBytes`: `body` holds the first `maxBytes` bytes and the rest was not read. */
  truncated: boolean;
}

export interface GitHubRequest {
  headers: Record<string, string>;
  /** Read at most this many bytes of the body; the request is cancelled past it. */
  maxBytes: number;
  timeoutMs?: number;
}

/** The transport: one GET. Tests inject this (no network). */
export type GitHubTransport = (url: string, req: GitHubRequest) => Promise<GitHubResponse>;

/** The host's HTTP path, reading at most `maxBytes` of the body (then cancelling the request). */
export const hostGitHubTransport: GitHubTransport = async (url, req) => {
  const res = await streamRequest({ url, headers: req.headers, timeoutMs: req.timeoutMs ?? 60_000, idleTimeoutMs: 30_000 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  // Leaving the loop early calls the body's return(), which cancels the request.
  for await (const chunk of res.body) {
    const room = req.maxBytes - size;
    if (chunk.length > room) {
      if (room > 0) chunks.push(chunk.subarray(0, room));
      size += Math.max(room, 0);
      truncated = true;
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.length;
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = v;
  return { status: res.status, headers, body, truncated };
};

export function isGitHubUrl(url: string): boolean {
  return GITHUB_ORIGINS.some((o) => url.startsWith(o));
}

/** `text` with `secret` replaced by `****` (a no-op without a secret). */
export function maskToken(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("****") : text;
}

/** Thrown for a GitHub rate limit (403/429 with `x-ratelimit-remaining: 0`, or a 429). */
export class GitHubRateLimitError extends Error {
  constructor(
    message: string,
    /** When GitHub says requests may resume (ms since the epoch). */
    readonly resetAt: number,
  ) {
    super(message);
    this.name = "GitHubRateLimitError";
  }
}

/** The longest wait ZeeChat believes (a bad or hostile reset time can't block /skills for days). */
export const MAX_RATE_LIMIT_WAIT_MS = 60 * 60 * 1000;

/** `resetAt` no later than an hour from `now`. */
export const clampResetAt = (resetAt: number, now: number) => Math.min(resetAt, now + MAX_RATE_LIMIT_WAIT_MS);

/** The rate-limit message of spec call 12; `minutes` rounded up, at least 1. */
export function rateLimitMessage(resetAt: number, now: number, withToken: boolean): string {
  const minutes = Math.max(1, Math.ceil((resetAt - now) / 60_000));
  const wait = `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return withToken
    ? `GitHub's rate limit for your token was reached; try again in ${wait}`
    : `GitHub's limit for anonymous use was reached; try again in ${wait}, or set skills.github_token`;
}

/**
 * When a response is a rate limit, the time it resets (ms since the epoch, at most an hour away);
 * else undefined. A rate limit: 403/429 with `x-ratelimit-remaining: 0`, any 429, or a 403 with
 * `retry-after` (GitHub's secondary limit). Without a reset time, `retry-after`, else one minute.
 */
export function rateLimitResetAt(res: Pick<GitHubResponse, "status" | "headers">, now: number): number | undefined {
  if (res.status !== 403 && res.status !== 429) return undefined;
  const remaining = res.headers["x-ratelimit-remaining"];
  const reset = Number(res.headers["x-ratelimit-reset"]);
  const retryAfterRaw = res.headers["retry-after"];
  const retryAfter = Number(retryAfterRaw);
  const after = Number.isFinite(retryAfter) && retryAfter > 0 ? now + retryAfter * 1000 : now + 60_000;
  let at: number | undefined;
  if (remaining === "0") at = Number.isFinite(reset) && reset > 0 ? reset * 1000 : after;
  else if (res.status === 429 || retryAfterRaw !== undefined) at = after;
  return at === undefined ? undefined : clampResetAt(at, now);
}

/** Thrown when GitHub refuses the configured token (401). */
export class GitHubAuthError extends Error {
  constructor() {
    super("GitHub refused skills.github_token (401); check the token");
    this.name = "GitHubAuthError";
  }
}

export interface GitHubClientOptions {
  transport?: GitHubTransport;
  /** A GitHub token (already resolved from `{env:}`); sent only when non-empty. */
  token?: string;
  now?: () => number;
}

/** GETs from the three GitHub origins with ZeeChat's headers. Errors never carry the token. */
export class GitHubClient {
  private readonly transport: GitHubTransport;
  private readonly token: string | undefined;
  private readonly now: () => number;

  constructor(opts: GitHubClientOptions = {}) {
    this.transport = opts.transport ?? hostGitHubTransport;
    this.token = opts.token?.trim() || undefined;
    this.now = opts.now ?? Date.now;
  }

  get hasToken(): boolean {
    return this.token !== undefined;
  }

  /**
   * One GET. Throws `GitHubRateLimitError` on a rate limit and `GitHubAuthError` on a 401 while a
   * token is set; any other status is returned. A
   * transport failure is rethrown as an Error with the token masked.
   */
  async get(url: string, opts: { maxBytes: number; accept?: string; headers?: Record<string, string>; timeoutMs?: number }): Promise<GitHubResponse> {
    if (!isGitHubUrl(url)) throw new Error("Only api.github.com, raw.githubusercontent.com and codeload.github.com can be read here.");
    const extra = Object.entries(opts.headers ?? {}).filter(([k]) => k.toLowerCase() !== "authorization");
    const headers: Record<string, string> = { ...Object.fromEntries(extra), Accept: opts.accept ?? API_ACCEPT, "User-Agent": USER_AGENT };
    const api = url.startsWith("https://api.github.com/");
    if (api) headers["X-GitHub-Api-Version"] = "2022-11-28";
    // The token goes to the API only: raw/codeload files are public and content-addressed, and a
    // redirect from them must never carry it elsewhere.
    if (this.token && api) headers.Authorization = `Bearer ${this.token}`;
    let res: GitHubResponse;
    try {
      res = await this.transport(url, { headers, maxBytes: opts.maxBytes, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    } catch (e) {
      throw new Error(this.mask(`Couldn't reach GitHub: ${e instanceof Error ? e.message : String(e)}`));
    }
    const now = this.now();
    const reset = rateLimitResetAt(res, now);
    if (reset !== undefined) throw new GitHubRateLimitError(rateLimitMessage(reset, now, this.hasToken), reset);
    if (res.status === 401 && this.hasToken && api) throw new GitHubAuthError();
    return res;
  }

  /** `text` with the token masked. */
  mask(text: string): string {
    return maskToken(text, this.token);
  }
}
