// llama.cpp `llama-server` model management. Router mode (started without -m) lists every model with a
// `status` at GET {root}/models and loads/unloads on demand; a single-model server is read-only.

import { num, str, type Endpoint, getJson, postJson, tryGetJson } from "./common";
import type { LoadedState, ManagedModel, ModelManager, ModelStatus } from "./types";

interface RouterEntry {
  id?: string;
  path?: string;
  /** `{value: "loaded" | "loading" | "unloaded", failed?, args?}` (older builds: a plain string). */
  status?: string | { value?: string; failed?: boolean };
  meta?: { size?: number; n_params?: number; n_ctx_train?: number };
}

interface ModelsResponse {
  data?: RouterEntry[];
  models?: RouterEntry[];
}

interface Props {
  model_path?: string;
  n_ctx?: number;
  default_generation_settings?: { n_ctx?: number };
}

const entriesOf = (j: ModelsResponse | undefined) => (Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : undefined);

/** Router mode is told apart by the per-model `status` (a plain llama-server lists models without one). */
export const isRouterListing = (j: ModelsResponse | undefined) => {
  const list = entriesOf(j);
  return !!list && list.length > 0 && list.every((e) => e && e.status !== undefined);
};

export function routerStatus(s: RouterEntry["status"]): ModelStatus {
  const value = typeof s === "string" ? s : s?.value;
  if (typeof s === "object" && s?.failed) return "failed";
  if (value === "loaded" || value === "loading") return value;
  return "unloaded";
}

/** "8.0B" from a parameter count (llama.cpp reports raw n_params). */
export function formatParams(n: number | undefined): string | undefined {
  if (!n || n <= 0) return undefined;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  return `${Math.round(n / 1e6)}M`;
}

const QUANT_RE = /(?:^|[-_.:])((?:I?Q\d(?:_[0-9A-Z]+)*)|F16|BF16|F32)(?=$|[-_.])/i;

/** Quantization guessed from a GGUF file name or HF tag ("…Q4_K_M.gguf", "repo:Q8_0"). */
export function quantFromName(name: string): string | undefined {
  const base = name.replace(/\.gguf$/i, "").split(/[\\/]/).pop() ?? name;
  return QUANT_RE.exec(base)?.[1]?.toUpperCase();
}

function toManaged(e: RouterEntry, status: ModelStatus): ManagedModel | undefined {
  const id = str(e.id) ?? str(e.path);
  if (!id) return undefined;
  const m: ManagedModel = { id, status };
  if (num(e.meta?.size)) m.sizeBytes = e.meta!.size;
  const params = formatParams(num(e.meta?.n_params));
  if (params) m.parameterSize = params;
  if (num(e.meta?.n_ctx_train)) m.maxContext = e.meta!.n_ctx_train;
  const q = quantFromName(str(e.path) ?? id);
  if (q) m.quantization = q;
  if (status === "loaded") m.loaded = {};
  return m;
}

export function parseRouterModels(j: ModelsResponse | undefined): ManagedModel[] {
  return (entriesOf(j) ?? []).map((e) => toManaged(e, routerStatus(e.status))).filter((m): m is ManagedModel => !!m);
}

const loadedMap = (models: ManagedModel[]) => new Map(models.filter((m) => m.status === "loaded").map((m) => [m.id, m.loaded ?? {}]));

export function llamaRouterManager(ep: Endpoint): ModelManager {
  const list = async () => parseRouterModels(await getJson<ModelsResponse>(ep, "/models"));
  return {
    backend: "llamacpp-router",
    list,
    loaded: async () => loadedMap(await list()),
    async load(id) {
      await postJson(ep, "/models/load", { model: id }, 300000);
    },
    async unload(model) {
      await postJson(ep, "/models/unload", { model: model.id }, 60000);
    },
  };
}

/** One model, fixed at server start: shown as loaded with the server's n_ctx; no actions. */
export function llamaSingleManager(ep: Endpoint): ModelManager {
  const list = async (): Promise<ManagedModel[]> => {
    const [models, props] = await Promise.all([tryGetJson<ModelsResponse>(ep, "/v1/models"), tryGetJson<Props>(ep, "/props")]);
    const ctx = num(props?.default_generation_settings?.n_ctx) ?? num(props?.n_ctx);
    const loaded: LoadedState = ctx ? { contextLength: ctx } : {};
    const fromList = (entriesOf(models) ?? []).map((e) => toManaged({ ...e, path: e.path ?? props?.model_path }, "loaded")).filter((m): m is ManagedModel => !!m);
    if (fromList.length) return fromList.map((m) => ({ ...m, loaded }));
    const path = str(props?.model_path);
    if (!path) return [];
    const id = path.split(/[\\/]/).pop() ?? path;
    return [{ id, status: "loaded", loaded, ...(quantFromName(path) ? { quantization: quantFromName(path) } : {}) }];
  };
  return { backend: "llamacpp-single", list, loaded: async () => loadedMap(await list()) };
}
