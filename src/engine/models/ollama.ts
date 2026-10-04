// Ollama model management: /api/tags, /api/ps, /api/pull, /api/delete, /api/copy, /api/show and
// load/unload through /api/generate with keep_alive.

import { readAllText, streamRequest } from "../http";
import { createNdjsonParser } from "../ndjson";
import { errorMessageFrom, joinUrl } from "../providers/common";
import { keepAliveValue } from "../providers/ollama";
import type { ProviderConfig } from "../types";
import { getJson, headersFor, num, postJson, send, str, type Endpoint } from "./common";
import type { LoadOptions, LoadedState, ManagedModel, ModelDetails, ModelManager, PullProgress } from "./types";

interface TagEntry {
  name?: string;
  model?: string;
  size?: number;
  details?: { parameter_size?: string; quantization_level?: string; family?: string };
}

interface PsEntry {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
  context_length?: number;
  expires_at?: string;
}

interface ShowResponse {
  modelfile?: string;
  template?: string;
  parameters?: string;
  license?: string;
  system?: string;
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export const DEFAULT_KEEP_ALIVE = "5m";

export function parsePs(j: { models?: PsEntry[] } | undefined): Map<string, LoadedState> {
  const out = new Map<string, LoadedState>();
  for (const m of j?.models ?? []) {
    const id = m.name ?? m.model;
    if (!id) continue;
    const s: LoadedState = {};
    if (num(m.size) !== undefined) s.sizeBytes = m.size;
    if (num(m.size_vram) !== undefined) s.vramBytes = m.size_vram;
    if (num(m.context_length)) s.contextLength = m.context_length;
    if (str(m.expires_at)) s.expiresAt = m.expires_at;
    out.set(id, s);
  }
  return out;
}

export function parseTags(j: { models?: TagEntry[] } | undefined): ManagedModel[] {
  const out: ManagedModel[] = [];
  for (const m of j?.models ?? []) {
    const id = m.name ?? m.model;
    if (!id) continue;
    const mm: ManagedModel = { id, status: "unloaded" };
    if (num(m.size)) mm.sizeBytes = m.size;
    if (str(m.details?.parameter_size)) mm.parameterSize = m.details!.parameter_size;
    if (str(m.details?.quantization_level)) mm.quantization = m.details!.quantization_level;
    if (str(m.details?.family)) mm.family = m.details!.family;
    out.push(mm);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Merges /api/ps into the listing (loaded models get `status: "loaded"`). */
export function withLoaded(models: ManagedModel[], loaded: Map<string, LoadedState>): ManagedModel[] {
  return models.map((m) => {
    const l = loaded.get(m.id);
    return l ? { ...m, status: "loaded", loaded: l } : { ...m, status: "unloaded", loaded: undefined };
  });
}

/**
 * Folds one /api/pull progress line into the running totals. Layers report `{digest, total, completed}`;
 * the overall progress is the sum over the layers seen so far.
 */
export function foldPull(layers: Map<string, { total: number; completed: number }>, line: Record<string, unknown>): PullProgress {
  const digest = str(line.digest);
  const total = num(line.total);
  if (digest && total) layers.set(digest, { total, completed: num(line.completed) ?? layers.get(digest)?.completed ?? 0 });
  const p: PullProgress = { status: str(line.status) ?? "" };
  if (layers.size) {
    let t = 0;
    let c = 0;
    for (const l of layers.values()) {
      t += l.total;
      c += Math.min(l.completed, l.total);
    }
    p.total = t;
    p.completed = c;
  }
  return p;
}

/** /api/show results per server + model (model_info for the fit estimator; cleared on pull/delete). */
const showCache = new Map<string, Promise<ModelDetails>>();
export const __clearShowCache = () => showCache.clear();

export function ollamaManager(cfg: Pick<ProviderConfig, "baseUrl" | "headers">, apiKey?: string): ModelManager {
  const ep: Endpoint = { root: cfg.baseUrl, headers: headersFor(cfg, apiKey) };
  const cacheKey = (id: string) => `${cfg.baseUrl}|${id}`;

  const loaded = async () => parsePs(await getJson<{ models?: PsEntry[] }>(ep, "/api/ps", 5000));

  return {
    backend: "ollama",

    async list() {
      const [tags, ps] = await Promise.all([getJson<{ models?: TagEntry[] }>(ep, "/api/tags", 15000), loaded().catch(() => new Map<string, LoadedState>())]);
      return withLoaded(parseTags(tags), ps);
    },

    loaded,

    async load(id: string, opts: LoadOptions = {}) {
      // No prompt = load only. num_ctx must match what chats send, or the first message reloads the model.
      const body: Record<string, unknown> = { model: id, keep_alive: keepAliveValue(opts.keepAlive?.trim() || DEFAULT_KEEP_ALIVE) };
      if (opts.contextLength) body.options = { num_ctx: opts.contextLength };
      await send(ep, "POST", "/api/generate", body, 300000);
    },

    async unload(model: ManagedModel) {
      await send(ep, "POST", "/api/generate", { model: model.id, keep_alive: 0 }, 60000);
    },

    async remove(id: string) {
      showCache.delete(cacheKey(id));
      await send(ep, "DELETE", "/api/delete", { model: id });
    },

    async copy(source: string, destination: string) {
      await send(ep, "POST", "/api/copy", { source, destination });
    },

    async pull(name: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal) {
      showCache.delete(cacheKey(name));
      const res = await streamRequest({
        url: joinUrl(ep.root, "/api/pull"),
        method: "POST",
        headers: ep.headers,
        body: JSON.stringify({ model: name, stream: true }),
        signal,
      });
      if (res.status < 200 || res.status >= 300) throw new Error(errorMessageFrom(res.status, await readAllText(res.body)));
      const parser = createNdjsonParser();
      const layers = new Map<string, { total: number; completed: number }>();
      let success = false;
      const handle = (lines: unknown[]) => {
        for (const raw of lines) {
          if (!raw || typeof raw !== "object") continue;
          const line = raw as Record<string, unknown>;
          if (str(line.error)) throw new Error(line.error as string);
          const p = foldPull(layers, line);
          if (p.status === "success") success = true;
          onProgress(p);
        }
      };
      for await (const chunk of res.body) handle(parser.push(chunk));
      handle(parser.flush());
      if (!success) throw new Error("Download ended before it finished");
    },

    show(id: string) {
      const key = cacheKey(id);
      let p = showCache.get(key);
      if (!p) {
        p = postJson<ShowResponse>(ep, "/api/show", { model: id }, 15000).then((j) => {
          const d: ModelDetails = {};
          if (str(j.modelfile)) d.modelfile = j.modelfile;
          if (str(j.template)) d.template = j.template;
          if (str(j.parameters)) d.parameters = j.parameters;
          if (str(j.license)) d.license = j.license;
          if (str(j.system)) d.system = j.system;
          if (Array.isArray(j.capabilities)) d.capabilities = j.capabilities;
          if (j.model_info && typeof j.model_info === "object") d.modelInfo = j.model_info;
          if (j.details && typeof j.details === "object") d.details = j.details;
          return d;
        });
        p.catch(() => showCache.delete(key));
        showCache.set(key, p);
      }
      return p;
    },
  };
}
