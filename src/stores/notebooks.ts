// Notebooks (raw completion mode): the list, the open document, debounced autosave, and generation
// (the text before the cursor is the prompt; the completion is inserted at the cursor).

import { create } from "zustand";
import { nanoid } from "nanoid";
import { notebooks as api, secrets, toAppError } from "../engine/ipc";
import { completionBackend, notebookParams, streamCompletion } from "../engine/notebook";
import { cleanParams } from "../engine/params";
import type { GenParams, Notebook, ProviderConfig, UsageEvent } from "../engine/types";
import { secretKeyFor, useProviders } from "./providers";
import { useSettings } from "./settings";

export const UNTITLED_NOTEBOOK = "Untitled notebook";
/** Autosave delay after the last edit. */
export const SAVE_DELAY_MS = 600;

/** Where the last generation went (for Undo and to select the new text). */
export interface LastGeneration {
  notebookId: string;
  /** Content before the generation. */
  before: string;
  start: number;
  end: number;
}

interface NotebooksState {
  items: Notebook[];
  loaded: boolean;
  activeId: string | null;
  generating: boolean;
  error?: string;
  /** A background save failure (the editor content is not on disk yet). */
  saveError?: string;
  /** Usage/timing of the last generation (shown under the editor). */
  usage?: UsageEvent;
  /** Undo target; cleared by the next user edit. */
  last: LastGeneration | null;
  load(): Promise<void>;
  /** Creates a notebook on the default (or first) model that can do raw completion, and opens it. */
  create(): Promise<Notebook>;
  open(id: string): void;
  close(): void;
  rename(id: string, title: string): void;
  remove(id: string): Promise<void>;
  /** User edit of the open notebook's text (autosaved). */
  setContent(content: string): void;
  setModel(providerId: string, modelId: string): void;
  setParams(params: GenParams | undefined): void;
  /** Streams a completion of the text before `cursor` (default: the end) and inserts it there. */
  generate(cursor?: number): Promise<void>;
  stop(): void;
  /** Restores the text from before the last generation. */
  undo(): void;
  clearError(): void;
  clearSaveError(): void;
  /** Writes pending edits now. */
  flush(): Promise<void>;
}

/** Providers that can do raw completion (enabled, not Anthropic/Gemini), with their models. */
export const completionProviders = (providers: ProviderConfig[]) => providers.filter((p) => p.enabled && completionBackend(p));

function defaultTarget(): { providerId: string | null; modelId: string | null } {
  const providers = completionProviders(useProviders.getState().providers);
  const s = useSettings.getState().settings;
  const preferred = providers.find((p) => p.id === s.defaultProviderId);
  if (preferred && s.defaultModelId) return { providerId: preferred.id, modelId: s.defaultModelId };
  const first = providers.find((p) => p.models.length) ?? providers[0];
  return { providerId: first?.id ?? null, modelId: first?.models[0]?.id ?? null };
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
let controller: AbortController | null = null;

export const useNotebooks = create<NotebooksState>((set, get) => {
  const find = (id: string | null) => (id ? get().items.find((n) => n.id === id) : undefined);

  const persist = async (id: string) => {
    timers.delete(id);
    const n = find(id);
    if (!n) return;
    try {
      await api.update(n);
      if (get().saveError) set({ saveError: undefined });
    } catch (e) {
      console.error("Failed to save notebook", e);
      set({ saveError: `Couldn't save "${n.title}": ${toAppError(e).message}` });
    }
  };
  const schedule = (id: string) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    timers.set(id, setTimeout(() => void persist(id), SAVE_DELAY_MS));
  };
  /** Patches a notebook in memory (stamping updatedAt) and schedules the save. */
  const patch = (id: string, changes: Partial<Notebook>) => {
    set({ items: get().items.map((n) => (n.id === id ? { ...n, ...changes, updatedAt: Date.now() } : n)) });
    schedule(id);
  };

  return {
    items: [],
    loaded: false,
    activeId: null,
    generating: false,
    last: null,

    async load() {
      try {
        set({ items: await api.list(), loaded: true });
      } catch (e) {
        console.error("Failed to load notebooks", e);
        set({ loaded: true });
      }
    },

    async create() {
      const now = Date.now();
      const n: Notebook = { id: nanoid(), title: UNTITLED_NOTEBOOK, content: "", ...defaultTarget(), createdAt: now, updatedAt: now };
      await api.create(n);
      set({ items: [n, ...get().items], activeId: n.id, error: undefined, saveError: undefined, usage: undefined, last: null });
      return n;
    },

    open(id) {
      if (get().activeId === id) return;
      if (get().generating) get().stop();
      set({ activeId: id, error: undefined, saveError: undefined, usage: undefined, last: null });
    },

    close() {
      if (get().generating) get().stop();
      set({ activeId: null });
    },

    rename(id, title) {
      patch(id, { title: title.trim() || UNTITLED_NOTEBOOK });
    },

    async remove(id) {
      const t = timers.get(id);
      if (t) clearTimeout(t);
      timers.delete(id);
      if (get().activeId === id) get().close();
      await api.delete(id);
      set({ items: get().items.filter((n) => n.id !== id), last: get().last?.notebookId === id ? null : get().last });
    },

    setContent(content) {
      const id = get().activeId;
      if (!id || get().generating) return;
      patch(id, { content });
      if (get().last) set({ last: null });
    },

    setModel(providerId, modelId) {
      const id = get().activeId;
      if (id) patch(id, { providerId, modelId });
    },

    setParams(params) {
      const id = get().activeId;
      if (id) patch(id, { params: cleanParams(params) });
    },

    async generate(cursor) {
      const n = find(get().activeId);
      if (!n || get().generating) return;
      const cfg = n.providerId ? useProviders.getState().find(n.providerId) : undefined;
      if (!cfg || !n.modelId) {
        set({ error: "Pick a model for this notebook first." });
        return;
      }
      if (!completionBackend(cfg)) {
        set({ error: `${cfg.name} doesn't offer raw text completion. Pick an Ollama or OpenAI-compatible model.` });
        return;
      }
      const at = Math.max(0, Math.min(cursor ?? n.content.length, n.content.length));
      const prompt = n.content.slice(0, at);
      const tail = n.content.slice(at);
      if (!prompt.trim()) {
        set({ error: "Write something first: the text before the cursor is the prompt." });
        return;
      }
      const ac = new AbortController();
      controller = ac;
      set({ generating: true, error: undefined, usage: undefined, last: { notebookId: n.id, before: n.content, start: at, end: at } });
      let generated = "";
      try {
        const apiKey = cfg.hasApiKey ? ((await secrets.get(secretKeyFor(cfg.id)).catch(() => null)) ?? undefined) : undefined;
        const params = notebookParams(cfg, n.modelId, useSettings.getState().settings, n.params);
        for await (const ev of streamCompletion(cfg, apiKey, { model: n.modelId, prompt, params }, ac.signal)) {
          if (ev.type === "text") {
            generated += ev.delta;
            patch(n.id, { content: prompt + generated + tail });
            set({ last: { notebookId: n.id, before: n.content, start: at, end: at + generated.length } });
          } else if (ev.type === "usage") set({ usage: ev });
          else if (ev.type === "error" && ev.message !== "cancelled") set({ error: ev.message });
        }
      } catch (e) {
        const err = toAppError(e);
        if (err.kind !== "cancelled") set({ error: err.message });
      } finally {
        if (controller === ac) controller = null;
        set({ generating: false });
        if (!generated) set({ last: null });
        await get().flush();
      }
    },

    stop() {
      controller?.abort();
      controller = null;
    },

    undo() {
      const last = get().last;
      if (!last || get().generating) return;
      patch(last.notebookId, { content: last.before });
      set({ last: null, usage: undefined });
    },

    clearError() {
      set({ error: undefined });
    },

    clearSaveError() {
      set({ saveError: undefined });
    },

    async flush() {
      await Promise.all(
        [...timers.entries()].map(([id, t]) => {
          clearTimeout(t);
          return persist(id);
        }),
      );
    },
  };
});
