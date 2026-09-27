import { create } from "zustand";
import { db, secrets, toAppError } from "../engine/ipc";
import { getAdapter } from "../engine/providers";
import type { ModelInfo, ProviderConfig, ProviderKind } from "../engine/types";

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
  testConnection(p: ProviderConfig, apiKey?: string): Promise<{ ok: boolean; message: string }>;
  modelOptions(): ModelOption[];
  find(id: string): ProviderConfig | undefined;
}

/** Fresh listing merged with user overrides (vision/tools/label) kept from the stored list. */
export function mergeModelLists(stored: ModelInfo[], fresh: ModelInfo[]): ModelInfo[] {
  const overrides = new Map(stored.map((m) => [m.id, m]));
  return fresh.map((m) => {
    const o = overrides.get(m.id);
    return o ? { ...m, ...o } : m;
  });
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
    const fresh = await getAdapter(p.kind).listModels(p, apiKey);
    const models = mergeModelLists(p.models, fresh);
    const next = { ...p, models };
    await db.upsertProvider(next);
    set((s) => ({ providers: s.providers.map((x) => (x.id === id ? next : x)) }));
    return models;
  },

  async testConnection(p, apiKey) {
    try {
      const key = apiKey ?? (p.hasApiKey ? ((await secrets.get(secretKeyFor(p.id))) ?? undefined) : undefined);
      const models = await getAdapter(p.kind).listModels(p, key);
      return { ok: true, message: `Connected. ${models.length} model${models.length === 1 ? "" : "s"} available.` };
    } catch (e) {
      return { ok: false, message: toAppError(e).message };
    }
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
