import { create } from "zustand";
import { db, secrets, toAppError } from "../engine/ipc";
import { cleanParams } from "../engine/params";
import { getAdapter, isLocalProvider, needsFlavorDetection, presetFlavor, shouldDetectFlavor } from "../engine/providers";
import type { GenParams, ModelInfo, ProviderConfig, ProviderFlavor, ProviderKind } from "../engine/types";

export const secretKeyFor = (providerId: string) => `provider:${providerId}`;

/** Credential Manager entry holding a provider's "Extra headers" values (often auth tokens). */
export const headersSecretKeyFor = (providerId: string) => `provider-headers:${providerId}`;

const hasHeaderValues = (h: Record<string, string> | undefined) => Object.values(h ?? {}).some((v) => v !== "");

/**
 * Writes the provider row with only the extra-header *names*; the values go to Credential Manager,
 * because headers commonly carry Authorization / x-api-key tokens and the row is plain SQLite.
 * Headers with no values (names only, as loaded from an older row) leave the stored values alone.
 */
async function persistProvider(p: ProviderConfig): Promise<void> {
  const headers = p.headers ?? {};
  const json = JSON.stringify(headers);
  if (hasHeaderValues(headers)) {
    if (vaultHeaders.get(p.id) !== json) {
      await secrets.set(headersSecretKeyFor(p.id), json);
      vaultHeaders.set(p.id, json);
    }
  } else if (Object.keys(headers).length === 0) {
    if (vaultHeaders.has(p.id)) {
      vaultHeaders.delete(p.id);
      await secrets.delete(headersSecretKeyFor(p.id)).catch(() => {});
    }
  } else {
    // Names only (the form shows names, never values): keep the stored values of headers that
    // still exist, and drop the values of headers the user removed.
    const stored = await storedHeaderValues(p.id);
    if (stored) {
      const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => k in headers));
      const next = JSON.stringify(kept);
      if (next !== JSON.stringify(stored)) {
        await secrets.set(headersSecretKeyFor(p.id), next);
        vaultHeaders.set(p.id, next);
      }
    }
  }
  await db.upsertProvider({ ...p, headers: Object.fromEntries(Object.keys(headers).map((k) => [k, ""])) });
}

/** Full stored header values (Credential Manager), or undefined when there are none. */
async function storedHeaderValues(providerId: string): Promise<Record<string, string> | undefined> {
  const cached = vaultHeaders.get(providerId);
  if (cached) {
    try {
      return JSON.parse(cached) as Record<string, string>;
    } catch {
      return undefined;
    }
  }
  const raw = await secrets.get(headersSecretKeyFor(providerId)).catch(() => null);
  if (!raw) return undefined;
  try {
    const values = JSON.parse(raw) as Record<string, string>;
    vaultHeaders.set(providerId, raw);
    return values;
  } catch {
    return undefined;
  }
}

/** Header JSON currently in Credential Manager per provider (this session), to skip redundant writes. */
const vaultHeaders = new Map<string, string>();

/** Fills extra-header values back in from Credential Manager; moves plain-text values stored by older versions. */
async function withHeadersFromVault(p: ProviderConfig): Promise<ProviderConfig> {
  if (!p.headers || Object.keys(p.headers).length === 0) return p;
  if (hasHeaderValues(p.headers)) {
    // stored in plain text by an older version: move it to Credential Manager now
    await persistProvider(p).catch((e) => console.error(`Failed to move ${p.name} headers to Credential Manager`, e));
    return p;
  }
  try {
    const raw = await secrets.get(headersSecretKeyFor(p.id));
    if (!raw) return p;
    const headers = { ...p.headers, ...(JSON.parse(raw) as Record<string, string>) };
    vaultHeaders.set(p.id, JSON.stringify(headers));
    return { ...p, headers };
  } catch {
    return p;
  }
}

/**
 * Makes each provider's `hasApiKey` match Credential Manager, persisting any correction. Repairs providers saved
 * with a key but the flag off (first-setup bug before 2.0.1), which made chats go out without the key.
 * A store read error leaves the flag alone.
 */
export async function reconcileKeys(providers: ProviderConfig[]): Promise<ProviderConfig[]> {
  return Promise.all(
    providers.map(async (p) => {
      let stored: boolean;
      try {
        stored = !!(await secrets.get(secretKeyFor(p.id)));
      } catch {
        return p;
      }
      if (stored === p.hasApiKey) return p;
      const next = { ...p, hasApiKey: stored };
      await persistProvider(next).catch(() => {});
      return next;
    }),
  );
}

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
  /** Records whether the model ignored "thinking off" in a reply (stored only when it changes). */
  noteThinkOff(providerId: string, modelId: string, ignored: boolean): Promise<void>;
  /** Effort levels a model's chat template listed when it rejected a request (see RunnerDeps.onThinkLevels). */
  noteThinkLevels(providerId: string, modelId: string, levels: string[]): Promise<void>;
  /**
   * Fire-and-forget, once per provider per session: detects the flavor of a local OpenAI-compatible
   * provider stored without one or as "generic" (refreshModels stores it) so later turns get
   * llama.cpp / llama-swap / LM Studio features. Also run for every such provider on load().
   */
  ensureFlavor(id: string): void;
  /**
   * Fire-and-forget: re-lists the models of every enabled local provider (Ollama, llama.cpp, llama-swap,
   * LM Studio) so renamed, added or removed models show without a manual Refresh. Listing never loads a
   * model. Skips a provider listed less than `minAgeMs` ago or still being listed; failures keep the
   * stored list. Hosted providers are left alone (a refresh would undo the user's edits to their list).
   */
  refreshLocal(minAgeMs?: number): void;
  modelOptions(): ModelOption[];
  find(id: string): ProviderConfig | undefined;
}

const flavorChecked = new Set<string>();
/** When refreshLocal last listed each provider (this session), and the ones it is listing now. */
const lastListed = new Map<string, number>();
const listing = new Set<string>();

/** Test hook. */
export function __resetRefreshState() {
  flavorChecked.clear();
  lastListed.clear();
  listing.clear();
}

/**
 * Fields the user edits; everything else (display name, context length, think levels, size…) comes from the
 * server. The display name is never edited in the app, so a model renamed on the server (llama-swap `name`) shows its new name.
 */
const USER_MODEL_KEYS = ["vision", "tools", "params"] as const;

/** Server facts kept from the stored list when the fresh one lacks them (llama-swap only reports n_ctx and the chat template while loaded). */
const STICKY_MODEL_KEYS = ["contextLength", "thinkLevels"] as const;

/** What ZeeChat learned from replies (the server never reports it): always kept. */
const LEARNED_MODEL_KEYS = ["ignoresThinkOff"] as const;

/**
 * Fresh listing merged with user overrides (vision/tools/params) kept from the stored list, and the
 * last known context length kept when the server doesn't report one this time.
 */
export function mergeModelLists(stored: ModelInfo[], fresh: ModelInfo[]): ModelInfo[] {
  const overrides = new Map(stored.map((m) => [m.id, m]));
  return fresh.map((m) => {
    const o = overrides.get(m.id);
    if (!o) return m;
    const out: Record<string, unknown> = { ...m };
    for (const k of USER_MODEL_KEYS) {
      if (o[k] !== undefined) out[k] = o[k];
    }
    for (const k of STICKY_MODEL_KEYS) {
      if (out[k] === undefined && o[k] !== undefined) out[k] = o[k];
    }
    for (const k of LEARNED_MODEL_KEYS) {
      if (o[k] !== undefined) out[k] = o[k];
    }
    return out as unknown as ModelInfo;
  });
}

/**
 * Lists models, identifying the server behind an OpenAI-compatible URL: the first time round, and every
 * time for a local/LAN URL (the server behind a port can change; the probes are read-only GETs that never
 * load a model). Hosted preset URLs are known to be generic and never probed. A detection that only finds
 * "generic" never replaces a specific server type set earlier (by hand or detected; a probe may just have
 * failed). Returns the config with its flavor filled in.
 */
async function listWithFlavor(p: ProviderConfig, apiKey: string | undefined): Promise<{ cfg: ProviderConfig; models: ModelInfo[] }> {
  const adapter = getAdapter(p.kind);
  if (p.kind !== "openai" || !adapter.detectFlavor || !shouldDetectFlavor(p)) return { cfg: p, models: await adapter.listModels(p, apiKey) };
  if (presetFlavor(p) === "generic") {
    const cfg: ProviderConfig = { ...p, flavor: p.flavor ?? "generic" };
    return { cfg, models: await adapter.listModels(cfg, apiKey) };
  }
  // The plain listing first: an unreachable server fails here, before any probing.
  let models = await adapter.listModels(p, apiKey);
  const detected = await adapter.detectFlavor(p, apiKey);
  const flavor = detected === "generic" && p.flavor ? p.flavor : detected;
  const cfg = { ...p, flavor };
  // Local servers know more than /models says (context length, vision): list again with the flavor set.
  if (flavor !== "generic" && flavor !== p.flavor) models = await adapter.listModels(cfg, apiKey);
  return { cfg, models };
}

export const useProviders = create<ProvidersState>((set, get) => ({
  providers: [],
  loaded: false,

  async load() {
    try {
      const providers = await reconcileKeys(await Promise.all((await db.listProviders()).map(withHeadersFromVault)));
      set({ providers, loaded: true });
      // Local servers may have changed since the last session (models renamed, added, removed): list them
      // again in the background. This also identifies ones stored without a recognised type.
      get().refreshLocal();
      for (const p of providers) if (p.enabled) get().ensureFlavor(p.id);
    } catch (e) {
      console.error("Failed to load providers", e);
      set({ loaded: true });
    }
  },

  async save(p, apiKey) {
    let hasApiKey: boolean;
    if (typeof apiKey === "string" && apiKey.trim()) {
      await secrets.set(secretKeyFor(p.id), apiKey.trim());
      // Read it back: a key that didn't reach Credential Manager must fail here, not at the first chat.
      if ((await secrets.get(secretKeyFor(p.id))) !== apiKey.trim()) {
        throw new Error("The API key couldn't be saved to Windows Credential Manager. Please try again.");
      }
      hasApiKey = true;
    } else if (apiKey === null) {
      await secrets.delete(secretKeyFor(p.id));
      hasApiKey = false;
    } else {
      // Key unchanged: the flag follows what is actually stored. (A key saved earlier in the same form —
      // e.g. by "Refresh models" — must not be dropped by a draft that still says "no key".)
      hasApiKey = !!(await secrets.get(secretKeyFor(p.id)).catch(() => (p.hasApiKey ? "kept" : null)));
    }
    const next: ProviderConfig = { ...p, hasApiKey, baseUrl: p.baseUrl.trim().replace(/\/+$/, "") };
    await persistProvider(next);
    set((s) => {
      const exists = s.providers.some((x) => x.id === next.id);
      return { providers: exists ? s.providers.map((x) => (x.id === next.id ? next : x)) : [...s.providers, next] };
    });
  },

  async remove(id) {
    await db.deleteProvider(id);
    await secrets.delete(secretKeyFor(id));
    vaultHeaders.delete(id);
    await secrets.delete(headersSecretKeyFor(id)).catch(() => {});
    set((s) => ({ providers: s.providers.filter((p) => p.id !== id) }));
  },

  async refreshModels(id) {
    const p = get().find(id);
    if (!p) throw new Error("Provider not found");
    const apiKey = p.hasApiKey ? ((await secrets.get(secretKeyFor(id))) ?? undefined) : undefined;
    const { cfg, models: fresh } = await listWithFlavor(p, apiKey);
    // Merged onto the provider as it is now: per-model edits made while listing are kept.
    const merge = (cur: ProviderConfig): ProviderConfig => ({ ...cur, ...(cfg.flavor ? { flavor: cfg.flavor } : {}), models: mergeModelLists(cur.models, fresh) });
    const cur = get().find(id) ?? p;
    const next = merge(cur);
    // Nothing changed (the usual background refresh): no write, no re-render.
    if (JSON.stringify(next) === JSON.stringify(cur)) return cur.models;
    await persistProvider(next);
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
    await persistProvider(next);
    set((s) => ({ providers: s.providers.map((x) => (x.id === providerId ? next : x)) }));
  },

  async noteThinkOff(providerId, modelId, ignored) {
    const p = get().find(providerId);
    const model = p?.models.find((m) => m.id === modelId);
    if (!p || !model || model.ignoresThinkOff === ignored) return;
    const next = { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, ignoresThinkOff: ignored } : m)) };
    await persistProvider(next);
    set((s) => ({ providers: s.providers.map((x) => (x.id === providerId ? next : x)) }));
  },

  async noteThinkLevels(providerId, modelId, levels) {
    const p = get().find(providerId);
    const model = p?.models.find((m) => m.id === modelId);
    if (!p || !model || model.thinkLevels?.join() === levels.join()) return;
    const next = { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, thinkLevels: levels } : m)) };
    await persistProvider(next);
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

  refreshLocal(minAgeMs = 0) {
    const now = Date.now();
    for (const p of get().providers) {
      if (!p.enabled || !isLocalProvider(p) || listing.has(p.id)) continue;
      const last = lastListed.get(p.id);
      if (last !== undefined && now - last < minAgeMs) continue;
      listing.add(p.id);
      lastListed.set(p.id, now);
      // A listing also identifies the server type: ensureFlavor needn't run again for it.
      flavorChecked.add(p.id);
      void get()
        .refreshModels(p.id)
        .catch(() => {})
        .finally(() => listing.delete(p.id));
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
