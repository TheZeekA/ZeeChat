// LM Studio model management: REST API v1 (/api/v1/models with loaded_instances, load, unload);
// older versions only have /api/v0/models (a `state` per model, no actions).

import { getJson, num, postJson, str, type Endpoint } from "./common";
import type { ManagedModel, ModelManager } from "./types";

interface V1Entry {
  key?: string;
  type?: string;
  architecture?: string;
  quantization?: { name?: string } | string;
  size_bytes?: number;
  params_string?: string;
  max_context_length?: number;
  loaded_instances?: Array<{ id?: string; config?: { context_length?: number } }>;
}

interface V0Entry {
  id?: string;
  type?: string;
  arch?: string;
  quantization?: string;
  state?: string;
  max_context_length?: number;
  loaded_context_length?: number;
}

export function parseV1(j: { models?: V1Entry[] } | undefined): ManagedModel[] | undefined {
  if (!Array.isArray(j?.models)) return undefined;
  const out: ManagedModel[] = [];
  for (const e of j.models) {
    const id = str(e?.key);
    if (!id) continue;
    const m: ManagedModel = { id, status: "unloaded" };
    if (str(e.type)) m.type = e.type;
    if (str(e.architecture)) m.family = e.architecture;
    const q = typeof e.quantization === "string" ? e.quantization : e.quantization?.name;
    if (str(q)) m.quantization = q;
    if (num(e.size_bytes)) m.sizeBytes = e.size_bytes;
    if (str(e.params_string)) m.parameterSize = e.params_string;
    if (num(e.max_context_length)) m.maxContext = e.max_context_length;
    const instances = (e.loaded_instances ?? []).filter((i) => str(i?.id));
    if (instances.length) {
      m.status = "loaded";
      m.loaded = { instanceIds: instances.map((i) => i.id!) };
      const ctx = num(instances[0].config?.context_length);
      if (ctx) m.loaded.contextLength = ctx;
    }
    out.push(m);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function parseV0(j: { data?: V0Entry[] } | undefined): ManagedModel[] {
  const out: ManagedModel[] = [];
  for (const e of j?.data ?? []) {
    const id = str(e?.id);
    if (!id) continue;
    const m: ManagedModel = { id, status: e.state === "loaded" ? "loaded" : "unloaded" };
    if (str(e.type)) m.type = e.type;
    if (str(e.arch)) m.family = e.arch;
    if (str(e.quantization)) m.quantization = e.quantization;
    if (num(e.max_context_length)) m.maxContext = e.max_context_length;
    if (m.status === "loaded") m.loaded = num(e.loaded_context_length) ? { contextLength: e.loaded_context_length } : {};
    out.push(m);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const loadedMap = (models: ManagedModel[]) => new Map(models.filter((m) => m.status === "loaded").map((m) => [m.id, m.loaded ?? {}]));

export function lmStudioManager(ep: Endpoint): ModelManager {
  const list = async () => parseV1(await getJson<{ models?: V1Entry[] }>(ep, "/api/v1/models")) ?? [];
  return {
    backend: "lmstudio",
    list,
    loaded: async () => loadedMap(await list()),
    async load(id, opts = {}) {
      const body: Record<string, unknown> = { model: id };
      if (opts.contextLength) body.context_length = opts.contextLength;
      if (opts.flashAttention !== undefined) body.flash_attention = opts.flashAttention;
      await postJson(ep, "/api/v1/models/load", body, 300000);
    },
    async unload(model) {
      for (const instance_id of model.loaded?.instanceIds ?? [model.id]) {
        await postJson(ep, "/api/v1/models/unload", { instance_id }, 60000);
      }
    },
  };
}

export function lmStudioV0Manager(ep: Endpoint): ModelManager {
  const list = async () => parseV0(await getJson<{ data?: V0Entry[] }>(ep, "/api/v0/models"));
  return { backend: "lmstudio-v0", list, loaded: async () => loadedMap(await list()) };
}
