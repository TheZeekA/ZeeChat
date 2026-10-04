import { create } from "zustand";
import { db, secrets, toAppError } from "../engine/ipc";
import { cleanParams } from "../engine/params";
import { getAdapter, needsFlavorDetection, presetFlavor } from "../engine/providers";
import type { GenParams, ModelInfo, ProviderConfig, ProviderFlavor, ProviderKind } from "../engine/types";

export const secretKeyFor = (providerId: string) => `provider:${providerId}`;

export interface ModelOption {
  providerId: string;
  providerName: string;
  kind: ProviderKind;
  model: ModelInfo;
}

interface ProvidersState {
  providers: ProviderConfig[];
  loaded: boolean;
  load(): Promise<void>;
  /** `apiKey`: string stores it, null deletes it, undefined leaves it unchanged. */
  save(p: ProviderConfig, apiKey?: string | null): Promise<void>;
  remove(id: string): Promise<void>;
  refreshModels(id: string): Promise<ModelInfo[]>;
  /** Lists models; also reports a newly detected server flavor for OpenAI-compatible providers. */
  testConnection(p: ProviderConfig, apiKey?: string): Promise<{ ok: boolean; message: string; flavor?: ProviderFlavor }>;
  /** Stores per-model generation overrides (undefined/empty clears them). */
  setModelParams(providerId: string, modelId: string, params: GenParams | undefined): Promise<void>;
  /**
   * Fire-and-forget, once per provider per session: detects the flavor of a pre-v2 local
   * OpenAI-compatible provider (refreshModels stores it) so later turns get llama.cpp/LM Studio features.
   */
  ensureFlavor(id: string): void;
  modelOptions(): ModelOption[];
  find(id: string): ProviderConfig | undefined;
}

const flavorChecked = new Set<string>();

/** Fields the user edits; everything else (context length, think levels, size…) comes from the server. */
const USER_MODEL_KEYS = ["label", "vision", "tools", "params"] as const;

/** Fresh listing merged with user overrides (vision/tools/label/params) kept from the stored list. */
export function mergeModelLists(stored: ModelInfo[], fresh: ModelInfo[]): ModelInfo[] {
  const overrides = new Map(stored.map((m) => [m.id, m]));
  return fresh.map((m) => {
    const o = overrides.get(m.id);
    if (!o) return m;
    const out: Record<string, unknown> = { ...m };
    for (const k of USER_MODEL_KEYS) {
      if (o[k] !== undefined) out[k] = o[k];
    }
    return out as unknown as ModelInfo;
  });
}

/**
 * Lists models, identifying the server behind an OpenAI-compatible URL the first time round (hosted
 * preset URLs are known to be generic and never probed). Returns the config with its flavor filled in.
 */
async function listWithFlavor(p: ProviderConfig, apiKey: string | undefined): Promise<{ cfg: ProviderConfig; models: ModelInfo[] }> {
  const adapter = getAdapter(p.kind);
  let models = await adapter.listModels(p, apiKey);
  if (p.kind !== "openai" || p.flavor || !adapter.detectFlavor) return { cfg: p, models };
  const flavor = presetFlavor(p) === "generic" ? "generic" : await adapter.detectFlavor(p, apiKey);
  const cfg = { ...p, flavor };
  // Local servers know more than /models says (context length, vision): list again with the flavor set.
  if (flavor !== "generic") models = await adapter.listModels(cfg, apiKey);
  return { cfg, models };
}

export const useProviders = create<ProvidersState>((set, get) => ({
  providers: [],
  loaded: false,

  async load() {
    try {
      const providers = await db.listProviders();
      set({ providers, loaded: true });
    } catch (e) {
      console.error("Failed to load providers", e);
      set({ loaded: true });
    }
  },

  async save(p, apiKey) {
    let hasApiKey = p.hasApiKey;
    if (typeof apiKey === "string" && apiKey.trim()) {
      await secrets.set(secretKeyFor(p.id), apiKey.trim());
      hasApiKey = true;
    } else if (apiKey === null) {
      await secrets.delete(secretKeyFor(p.id));
      hasApiKey = false;
    }
    const next: ProviderConfig = { ...p, hasApiKey, baseUrl: p.baseUrl.trim().replace(/\/+$/, "") };
    await db.upsertProvider(next);
    set((s) => {
      const exists = s.providers.some((x) => x.id === next.id);
      return { providers: exists ? s.providers.map((x) => (x.id === next.id ? next : x)) : [...s.providers, next] };
    });
  },

  async remove(id) {
    await db.deleteProvider(id);
    await secrets.delete(secretKeyFor(id));
    set((s) => ({ providers: s.providers.filter((p) => p.id !== id) }));
  },

  async refreshModels(id) {
    const p = get().find(id);
    if (!p) throw new Error("Provider not found");
    const apiKey = p.hasApiKey ? ((await secrets.get(secretKeyFor(id))) ?? undefined) : undefined;
    const { cfg, models: fresh } = await listWithFlavor(p, apiKey);
    // Merged onto the provider as it is now: per-model edits made while listing are kept.
    const merge = (cur: ProviderConfig): ProviderConfig => ({ ...cur, ...(cfg.flavor ? { flavor: cfg.flavor } : {}), models: mergeModelLists(cur.models, fresh) });
    const next = merge(get().find(id) ?? p);
    await db.upsertProvider(next);
    set((s) => ({ providers: s.providers.map((x) => (x.id === id ? merge(x) : x)) }));
    return get().find(id)?.models ?? next.models;
  },

  async testConnection(p, apiKey) {
    try {
      const key = apiKey ?? (p.hasApiKey ? ((await secrets.get(secretKeyFor(p.id))) ?? undefined) : undefined);
      const { cfg, models } = await listWithFlavor(p, key);
      const res: { ok: boolean; message: string; flavor?: ProviderFlavor } = {
        ok: true,
        message: `Connected. ${models.length} model${models.length === 1 ? "" : "s"} available.`,
      };
      if (cfg.flavor && cfg.flavor !== p.flavor) res.flavor = cfg.flavor;
      return res;
    } catch (e) {
      return { ok: false, message: toAppError(e).message };
    }
  },

  async setModelParams(providerId, modelId, params) {
    const p = get().find(providerId);
    if (!p) throw new Error("Provider not found");
    const clean = cleanParams(params);
    const models = p.models.map((m) => {
      if (m.id !== modelId) return m;
      const { params: _old, ...rest } = m;
      return clean ? { ...rest, params: clean } : rest;
    });
    const next = { ...p, models };
    await db.upsertProvider(next);
    set((s) => ({ providers: s.providers.map((x) => (x.id === providerId ? next : x)) }));
  },

  ensureFlavor(id) {
    const p = get().find(id);
    if (!p || !needsFlavorDetection(p) || flavorChecked.has(id)) return;
    flavorChecked.add(id);
    void get()
      .refreshModels(id)
      .catch(() => {});
  },

  modelOptions() {
    return get()
      .providers.filter((p) => p.enabled)
      .flatMap((p) => p.models.map((model) => ({ providerId: p.id, providerName: p.name, kind: p.kind, model })));
  },

  find(id) {
    return get().providers.find((p) => p.id === id);
  },
}));
