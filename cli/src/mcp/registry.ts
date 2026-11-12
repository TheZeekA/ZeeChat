// The official MCP Registry (spec "What exists today", calls 6, 8, 14): searching it for `/mcp`'s
// browser. Read-only and keyless; every request goes to registry.modelcontextprotocol.io through
// the host's HTTP path (`stream_request`, the one providers use, so proxies and TLS behave the
// same). Tests inject the fetcher.
//
// API path: `GET /v0.1/servers?search=<text>&version=latest&limit=<n>&cursor=<c>` and
// `GET /v0.1/servers/<name>/versions/latest`. Source: the registry's own API reference
// (github.com/modelcontextprotocol/registry, docs/reference/api/official-registry-api.md and
// generic-registry-api.md, read 2026-11-12), which documents only `/v0.1/` paths; `version=latest`
// returns only each server's latest version, marked `_meta[OFFICIAL].isLatest`. A nonempty search
// needs at least 3 characters (case-insensitive substring of the server name).
//
// Everything the registry sends is untrusted: the JSON is read field by field (anything of the
// wrong type is dropped), lists are capped, and every string shown is cleaned of control and
// format characters and capped (`cleanText`).

import { readAllText, streamRequest } from "../../../src/engine/http";

export const REGISTRY_ORIGIN = "https://registry.modelcontextprotocol.io";
export const REGISTRY_API = "/v0.1/servers";
const OFFICIAL = "io.modelcontextprotocol.registry/official";
export const PAGE_SIZE = 30;
export const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 100;
/** Largest response read (a page of 30 servers is far smaller). */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 100;
const MAX_FIELD = 4000;

export interface RegistryInput {
  name?: string;
  description?: string;
  value?: string;
  default?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  choices?: string[];
  variables?: Record<string, RegistryInput>;
}
export interface RegistryArgument extends RegistryInput {
  type: string;
  valueHint?: string;
  isRepeated?: boolean;
}
export interface RegistryPackage {
  registryType: string;
  registryBaseUrl?: string;
  identifier: string;
  version?: string;
  runtimeHint?: string;
  transport?: string;
  packageArguments: RegistryArgument[];
  runtimeArguments: RegistryArgument[];
  environmentVariables: RegistryInput[];
  /** More arguments or variables than ZeeChat reads (the entry is then not installable). */
  tooMany?: boolean;
}
export interface RegistryServer {
  name: string;
  title?: string;
  description?: string;
  version?: string;
  repository?: string;
  websiteUrl?: string;
  packages: RegistryPackage[];
  remotes: number;
}
export interface RegistryEntry {
  server: RegistryServer;
  isLatest?: boolean;
  status?: string;
  publishedAt?: string;
}
export interface RegistryPage {
  entries: RegistryEntry[];
  nextCursor?: string;
}

/** Text from the registry, fit to show: control and format characters removed, one line, capped. */
export function cleanText(s: string | undefined, max = 200): string {
  if (!s) return "";
  const t = s
    .replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  const chars = Array.from(t);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : t;
}

// ---- reading the JSON ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length <= MAX_FIELD ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function input(v: Obj, depth = 0): RegistryInput {
  const choices = list(v.choices).filter((c): c is string => typeof c === "string" && c.length <= 200).slice(0, 50);
  const out: RegistryInput = {};
  const set = <K extends keyof RegistryInput>(k: K, x: RegistryInput[K] | undefined) => {
    if (x !== undefined) out[k] = x;
  };
  set("name", str(v.name));
  set("description", str(v.description));
  set("value", str(v.value));
  set("default", str(v.default));
  set("isRequired", bool(v.isRequired));
  set("isSecret", bool(v.isSecret));
  if (choices.length) out.choices = choices;
  if (depth === 0 && isObj(v.variables)) {
    const vars: Record<string, RegistryInput> = {};
    for (const [k, x] of Object.entries(v.variables).slice(0, 20)) if (isObj(x)) vars[k] = input(x, 1);
    out.variables = vars;
  }
  return out;
}

function argument(v: unknown): RegistryArgument | undefined {
  if (!isObj(v)) return undefined;
  const type = str(v.type);
  if (!type) return undefined;
  const a: RegistryArgument = { ...input(v), type };
  const hint = str(v.valueHint);
  if (hint !== undefined) a.valueHint = hint;
  if (v.isRepeated === true) a.isRepeated = true;
  return a;
}

function pkg(v: unknown): RegistryPackage | undefined {
  if (!isObj(v)) return undefined;
  const registryType = str(v.registryType);
  const identifier = str(v.identifier);
  if (!registryType || !identifier) return undefined;
  const rawArgs = list(v.packageArguments);
  const rawRuntime = list(v.runtimeArguments);
  const rawEnv = list(v.environmentVariables);
  const p: RegistryPackage = {
    registryType,
    identifier,
    packageArguments: rawArgs.slice(0, MAX_ITEMS).flatMap((a) => argument(a) ?? []),
    runtimeArguments: rawRuntime.slice(0, MAX_ITEMS).flatMap((a) => argument(a) ?? []),
    environmentVariables: rawEnv.slice(0, MAX_ITEMS).flatMap((e) => (isObj(e) ? [input(e)] : [])),
  };
  if (rawArgs.length > MAX_ITEMS || rawRuntime.length > MAX_ITEMS || rawEnv.length > MAX_ITEMS) p.tooMany = true;
  const base = str(v.registryBaseUrl);
  if (base !== undefined) p.registryBaseUrl = base;
  const version = str(v.version);
  if (version !== undefined) p.version = version;
  const hint = str(v.runtimeHint);
  if (hint !== undefined) p.runtimeHint = hint;
  if (isObj(v.transport)) {
    const t = str(v.transport.type);
    if (t !== undefined) p.transport = t;
  }
  return p;
}

/** One `servers[]` item (or a single server answer), or undefined when it has no name. */
export function parseEntry(v: unknown): RegistryEntry | undefined {
  if (!isObj(v) || !isObj(v.server)) return undefined;
  const s = v.server;
  const name = str(s.name);
  if (!name || name.length > 300) return undefined;
  const server: RegistryServer = {
    name,
    packages: list(s.packages).slice(0, 20).flatMap((p) => pkg(p) ?? []),
    remotes: list(s.remotes).length,
  };
  for (const k of ["title", "description", "version", "websiteUrl"] as const) {
    const x = str(s[k]);
    if (x !== undefined) server[k] = x;
  }
  if (isObj(s.repository)) {
    const url = str(s.repository.url);
    if (url !== undefined) server.repository = url;
  }
  const entry: RegistryEntry = { server };
  const meta = isObj(v._meta) && isObj(v._meta[OFFICIAL]) ? v._meta[OFFICIAL] : undefined;
  if (meta) {
    const latest = bool(meta.isLatest);
    if (latest !== undefined) entry.isLatest = latest;
    const status = str(meta.status);
    if (status !== undefined) entry.status = status;
    const at = str(meta.publishedAt);
    if (at !== undefined) entry.publishedAt = at;
  }
  return entry;
}

/**
 * Compares versions semver-style: the release part numerically (`1.10.0` > `1.9.2`), then a
 * `-prerelease` ranks below the plain release (`1.0.0-beta` < `1.0.0`); `+build` is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const noBuild = v.split("+")[0];
    const i = noBuild.indexOf("-");
    return i < 0 ? { rel: noBuild, pre: undefined } : { rel: noBuild.slice(0, i), pre: noBuild.slice(i + 1) };
  };
  const x = split(a);
  const y = split(b);
  const c = compareParts(x.rel, y.rel);
  if (c !== 0) return c;
  if (x.pre === undefined) return y.pre === undefined ? 0 : 1;
  if (y.pre === undefined) return -1;
  return compareParts(x.pre, y.pre);
}

function compareParts(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return y === undefined ? 0 : -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Latest versions only: the registry's own `isLatest` when it says, otherwise the newest version
 * per name. Deleted entries are dropped. Order is kept (first appearance of each name).
 */
export function latestOnly(entries: RegistryEntry[]): RegistryEntry[] {
  const kept = entries.filter((e) => e.isLatest !== false && e.status !== "deleted");
  const best = new Map<string, RegistryEntry>();
  const order: string[] = [];
  for (const e of kept) {
    const cur = best.get(e.server.name);
    if (!cur) {
      best.set(e.server.name, e);
      order.push(e.server.name);
      continue;
    }
    if (cur.isLatest === true) continue;
    if (e.isLatest === true) {
      best.set(e.server.name, e);
      continue;
    }
    const c = compareVersions(e.server.version ?? "", cur.server.version ?? "");
    if (c > 0 || (c === 0 && (e.publishedAt ?? "") > (cur.publishedAt ?? ""))) best.set(e.server.name, e);
  }
  return order.map((n) => best.get(n)!);
}

// ---- fetching ----

/** GETs a registry URL: its status and body text. */
export type RegistryFetch = (url: string) => Promise<{ status: number; text: string }>;

/** The host's HTTP path (`stream_request`), JSON only, at most MAX_RESPONSE_BYTES. */
export const hostRegistryFetch: RegistryFetch = async (url) => {
  if (!url.startsWith(`${REGISTRY_ORIGIN}/`)) throw new Error("Only the MCP Registry can be read here.");
  const res = await streamRequest({ url, headers: { Accept: "application/json" }, timeoutMs: 30_000, idleTimeoutMs: 20_000 });
  let size = 0;
  const capped: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) throw new Error("The MCP Registry's answer is too large.");
        yield chunk;
      }
    },
  };
  return { status: res.status, text: await readAllText(capped) };
};

export const MIN_SEARCH = 3;

export class RegistryClient {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private readonly fetch: RegistryFetch;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(opts: { fetch?: RegistryFetch; now?: () => number; ttlMs?: number } = {}) {
    this.fetch = opts.fetch ?? hostRegistryFetch;
    this.now = opts.now ?? Date.now;
    this.ttl = opts.ttlMs ?? CACHE_TTL_MS;
  }

  private async getJson(url: string): Promise<unknown> {
    const hit = this.cache.get(url);
    if (hit && this.now() - hit.at < this.ttl) return hit.value;
    let r: { status: number; text: string };
    try {
      r = await this.fetch(url);
    } catch (e) {
      throw new Error(`Couldn't reach the MCP Registry: ${cleanText(e instanceof Error ? e.message : String(e), 200)}`);
    }
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new Error(`The MCP Registry answered ${r.status}; try again later.`);
    let value: unknown;
    try {
      value = JSON.parse(r.text);
    } catch {
      throw new Error("The MCP Registry sent something ZeeChat can't read.");
    }
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(url, { at: this.now(), value });
    return value;
  }

  /** One page of servers matching `query` (empty: all), latest versions only. */
  async search(query: string, cursor?: string): Promise<RegistryPage> {
    const q = query.trim();
    if (q && Array.from(q).length < MIN_SEARCH) throw new Error(`Type at least ${MIN_SEARCH} characters to search.`);
    const params = new URLSearchParams();
    if (q) params.set("search", q);
    params.set("version", "latest");
    params.set("limit", String(PAGE_SIZE));
    if (cursor) params.set("cursor", cursor);
    const data = await this.getJson(`${REGISTRY_ORIGIN}${REGISTRY_API}?${params.toString()}`);
    if (!isObj(data)) throw new Error("The MCP Registry sent something ZeeChat can't read.");
    const entries = latestOnly(list(data.servers).slice(0, 200).flatMap((s) => parseEntry(s) ?? []));
    const next = isObj(data.metadata) ? str(data.metadata.nextCursor) : undefined;
    return { entries, ...(next && next.length <= 1000 ? { nextCursor: next } : {}) };
  }

  /** A server's latest version by its registry name (undefined when the registry doesn't know it). */
  async latest(name: string): Promise<RegistryEntry | undefined> {
    const data = await this.getJson(`${REGISTRY_ORIGIN}${REGISTRY_API}/${encodeURIComponent(name)}/versions/latest`);
    return data === undefined ? undefined : parseEntry(data);
  }
}
