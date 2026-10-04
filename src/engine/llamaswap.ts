// llama-swap (github.com/mostlygeek/llama-swap): a proxy that starts one llama-server per model on demand.
// The OpenAI-compatible endpoints route by the body's `model`; llama-server's own endpoints (`/tokenize`,
// `/slots`, `/props` with n_ctx, `/v1/chat/completions/control`) are only reachable per model through
// `{root}/upstream/<model>/<path>`. Any request for a model that isn't running STARTS it (loads it into
// VRAM, possibly unloading another), so background features only use the passthrough when `/running`
// says the model is ready and silently skip (or estimate) otherwise.
//
//   GET  {root}/v1/models                → {data:[{id, name, owned_by:"llama-swap", meta:{llamaswap:{type}, n_ctx?}, status:{value}}]}
//   GET  {root}/running                  → {running:[{model, state: starting|ready|stopping…, cmd, proxy, ttl}]}
//   POST {root}/api/models/unload        → unload all
//   POST {root}/api/models/unload/<id>   → unload one

import { fetchJson, joinUrl, serverRoot } from "./providers/common";
import type { ProviderConfig } from "./types";

export interface SwapListEntry {
  id?: unknown;
  name?: unknown;
  owned_by?: unknown;
  meta?: { llamaswap?: unknown; n_ctx?: unknown } & Record<string, unknown>;
  status?: { value?: unknown } | unknown;
}

/** A `/v1/models` answer from llama-swap: some entry carries `meta.llamaswap` or `owned_by: "llama-swap"`. */
export function isLlamaSwapListing(j: unknown): boolean {
  const data = (j as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return false;
  return data.some((e: SwapListEntry) => !!e && typeof e === "object" && (!!e.meta?.llamaswap || e.owned_by === "llama-swap"));
}

/** The listing's `status.value` ("loaded" / "unloaded"; others possible). */
export const listStatus = (e: SwapListEntry): string | undefined => {
  const v = (e.status as { value?: unknown } | undefined)?.value;
  return typeof v === "string" ? v : typeof e.status === "string" ? e.status : undefined;
};

// ---- launch command ------------------------------------------------------------------

export interface LaunchInfo {
  /** The raw `cmd` from the llama-swap config (as /running reports it). */
  cmd: string;
  /** Every `-flag value` / `--flag` pair, in order (value "" for switches). */
  flags: Array<[string, string]>;
  port?: number;
  /** `--model` / `-m` path. */
  modelPath?: string;
  /** File name of modelPath. */
  modelFile?: string;
  ctxSize?: number;
  cacheTypeK?: string;
  cacheTypeV?: string;
  gpuLayers?: string;
  parallel?: number;
}

/** Splits a command line on whitespace/newlines, honouring "…" and '…' (backslashes are path separators). */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let has = false;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

const isFlag = (a: string) => /^--?[A-Za-z]/.test(a);

const ALIASES: Record<string, string[]> = {
  port: ["--port"],
  model: ["--model", "-m"],
  ctx: ["--ctx-size", "-c"],
  ctk: ["--cache-type-k", "-ctk"],
  ctv: ["--cache-type-v", "-ctv"],
  ngl: ["--n-gpu-layers", "--gpu-layers", "-ngl"],
  parallel: ["--parallel", "-np"],
};

/** Parses llama-server's launch flags out of a llama-swap `cmd` (newline- or space-separated). */
export function parseLaunchCmd(cmd: string): LaunchInfo {
  const args = splitCommand(cmd);
  const flags: Array<[string, string]> = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (!isFlag(a)) continue;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    if (eq > 0) {
      flags.push([a.slice(0, eq), a.slice(eq + 1)]);
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && (!isFlag(next) || /^-\d/.test(next))) {
      flags.push([a, next]);
      i++;
    } else flags.push([a, ""]);
  }
  const get = (k: keyof typeof ALIASES) => {
    for (let i = flags.length - 1; i >= 0; i--) if (ALIASES[k].includes(flags[i][0])) return flags[i][1] || undefined;
    return undefined;
  };
  const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);
  const info: LaunchInfo = { cmd, flags };
  const port = int(get("port"));
  if (port) info.port = port;
  const model = get("model");
  if (model) {
    info.modelPath = model;
    info.modelFile = model.split(/[\\/]/).pop() ?? model;
  }
  const ctx = int(get("ctx"));
  if (ctx) info.ctxSize = ctx;
  const ctk = get("ctk");
  if (ctk) info.cacheTypeK = ctk;
  const ctv = get("ctv");
  if (ctv) info.cacheTypeV = ctv;
  const ngl = get("ngl");
  if (ngl) info.gpuLayers = ngl;
  const np = int(get("parallel"));
  if (np) info.parallel = np;
  return info;
}

// ---- running models (cached) ---------------------------------------------------------

export interface SwapRunning {
  model: string;
  /** "starting" | "ready" | "stopping" | "shutdown"… */
  state: string;
  cmd?: string;
  proxy?: string;
  ttl?: number;
  name?: string;
}

export const RUNNING_CACHE_MS = 5000;

const runningCache = new Map<string, { at: number; value: Map<string, SwapRunning> | undefined }>();
const runningInflight = new Map<string, Promise<Map<string, SwapRunning> | undefined>>();

const cacheKey = (cfg: Pick<ProviderConfig, "id" | "baseUrl">) => `${cfg.id}|${serverRoot(cfg.baseUrl)}`;

/** Test hook. */
export function __resetLlamaSwap() {
  runningCache.clear();
  runningInflight.clear();
}

/** Forget the cached `/running` answer (after load/unload). */
export const invalidateRunning = (cfg: Pick<ProviderConfig, "id" | "baseUrl">) => runningCache.delete(cacheKey(cfg));

function headers(cfg: Pick<ProviderConfig, "headers">, apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", ...(cfg.headers ?? {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

export function parseRunning(j: unknown): Map<string, SwapRunning> {
  const list = (j as { running?: unknown } | undefined)?.running;
  const out = new Map<string, SwapRunning>();
  if (!Array.isArray(list)) return out;
  for (const e of list as Array<Record<string, unknown>>) {
    if (!e || typeof e.model !== "string") continue;
    const r: SwapRunning = { model: e.model, state: typeof e.state === "string" ? e.state : "ready" };
    if (typeof e.cmd === "string") r.cmd = e.cmd;
    if (typeof e.proxy === "string") r.proxy = e.proxy;
    if (typeof e.ttl === "number") r.ttl = e.ttl;
    if (typeof e.name === "string" && e.name) r.name = e.name;
    out.set(e.model, r);
  }
  return out;
}

/**
 * `GET {root}/running` (read-only; never starts anything), cached ~5 s per provider. Undefined when the
 * server doesn't answer. `fresh` skips the cache.
 */
export async function runningModels(
  cfg: Pick<ProviderConfig, "id" | "baseUrl" | "headers">,
  apiKey?: string,
  opts: { fresh?: boolean } = {},
): Promise<Map<string, SwapRunning> | undefined> {
  const key = cacheKey(cfg);
  const hit = runningCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < RUNNING_CACHE_MS) return hit.value;
  let p = runningInflight.get(key);
  if (!p) {
    p = (async () => {
      try {
        const j = await fetchJson<unknown>({ url: joinUrl(serverRoot(cfg.baseUrl), "/running"), method: "GET", headers: headers(cfg, apiKey), timeoutMs: 5000 });
        return parseRunning(j);
      } catch {
        return undefined;
      }
    })();
    runningInflight.set(key, p);
    void p.then((value) => {
      runningCache.set(key, { at: Date.now(), value });
      runningInflight.delete(key);
    });
  }
  return p;
}

/** URL path segment(s) for a model id (ids may contain `/`, kept as separators like llama-swap expects). */
export const modelPath = (id: string) => id.split("/").map(encodeURIComponent).join("/");

/** `{root}/upstream/<model>` — reaching it STARTS the model when it isn't running. */
export const upstreamUrl = (cfg: Pick<ProviderConfig, "baseUrl">, modelId: string) => joinUrl(serverRoot(cfg.baseUrl), `/upstream/${modelPath(modelId)}`);

/** Whether llama-swap reports `modelId` running and ready (cached ~5 s unless `fresh`). */
export async function isModelReady(cfg: ProviderConfig, apiKey: string | undefined, modelId: string, opts: { fresh?: boolean } = {}): Promise<boolean> {
  const running = await runningModels(cfg, apiKey, opts);
  return running?.get(modelId)?.state === "ready";
}

/**
 * Base URL of the llama-server that serves `modelId`, for its native endpoints: the server root for
 * llama.cpp, the upstream passthrough for llama-swap — but only while that model is running and ready
 * (never wakes a model up). Undefined otherwise.
 */
export async function llamaServerBase(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  modelId: string,
  opts: { fresh?: boolean } = {},
): Promise<string | undefined> {
  if (cfg.kind !== "openai") return undefined;
  if (cfg.flavor === "llamacpp") return serverRoot(cfg.baseUrl);
  if (cfg.flavor === "llamaswap") return (await isModelReady(cfg, apiKey, modelId, opts)) ? upstreamUrl(cfg, modelId) : undefined;
  return undefined;
}
