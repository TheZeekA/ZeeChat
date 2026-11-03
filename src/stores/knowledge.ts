// Knowledge bases: the list, their documents, indexing (extract + chunk in Rust, embed here in batches,
// store in Rust) with per-document progress and cancellation, and which KBs the active chat uses.

import { create } from "zustand";
import { documentInput, embedTexts } from "../engine/embeddings";
import { kb, secrets, toAppError, type KbChunkText, type KbDocument, type KnowledgeBase } from "../engine/ipc";
import type { Part, ProviderConfig } from "../engine/types";
import { secretKeyFor, useProviders } from "./providers";
import { useSettings } from "./settings";

/** Chunks embedded per request. */
export const EMBED_BATCH = 16;

export interface DocProgress {
  done: number;
  total: number;
}

interface KnowledgeState {
  /** Every KB, temporary ones (chat attachments) included. */
  kbs: KnowledgeBase[];
  docs: Record<string, KbDocument[]>;
  /** Embedding progress of documents being indexed (by document id). */
  progress: Record<string, DocProgress>;
  /** KBs indexing right now (by KB id). */
  busy: Record<string, boolean>;
  loaded: boolean;
  /** Chat whose attachments `chatKbIds` holds; null = the new-chat draft. */
  chatId: string | null;
  chatKbIds: string[];
  error?: string;
  load(): Promise<void>;
  loadDocs(kbId: string): Promise<void>;
  create(name: string, providerId: string, modelId: string): Promise<KnowledgeBase>;
  /** Rename / change the embedding model (a new model re-embeds every document). */
  update(id: string, name: string, providerId: string, modelId: string): Promise<void>;
  remove(id: string): Promise<void>;
  addFiles(kbId: string, paths: string[]): Promise<void>;
  addText(kbId: string, name: string, text: string): Promise<void>;
  removeDocument(kbId: string, docId: string): Promise<void>;
  /** Clears every vector and embeds all chunks again. */
  reindex(kbId: string): Promise<void>;
  /** Embeds chunks still missing a vector (after a cancel or an error). */
  resume(kbId: string, docId?: string): Promise<void>;
  cancel(kbId: string): void;
  /** Loads the KBs attached to `chatId` (null = new-chat draft, kept in memory). */
  syncChat(chatId: string | null): Promise<void>;
  setChatKbs(ids: string[]): Promise<void>;
  toggleChatKb(id: string): Promise<void>;
  /** Attaches the draft's KBs to a chat that was just created from it. */
  adoptDraft(conversationId: string): Promise<void>;
  /** "Index instead of pasting": a temporary KB holding `part`, attached to the current chat. */
  indexAttachment(part: Extract<Part, { type: "file" }>, path?: string): Promise<void>;
  clearError(): void;
}

const controllers = new Map<string, AbortController>();
/** Bumped when a KB gets a fresh controller (reindex/update), so queued old jobs can bail out. */
const generations = new Map<string, number>();
/** Indexing runs one job at a time (a local server embeds faster without contention). */
let chain: Promise<void> = Promise.resolve();
const enqueue = (job: () => Promise<void>) => {
  const run = chain.then(job, job);
  chain = run.catch(() => {});
  return run;
};

const apiKeyFor = async (cfg: ProviderConfig) =>
  cfg.hasApiKey ? ((await secrets.get(secretKeyFor(cfg.id)).catch(() => null)) ?? undefined) : undefined;

const message = (e: unknown) => toAppError(e).message;

/** Embedding target for temporary KBs: the remembered default, else the newest regular KB's model. */
export function defaultEmbedTarget(kbs: KnowledgeBase[]): { providerId: string; modelId: string } | undefined {
  const want = useSettings.getState().settings.knowledge.defaultEmbed;
  const providers = useProviders.getState().providers;
  if (want && providers.some((p) => p.id === want.providerId && p.enabled)) return want;
  const last = [...kbs].reverse().find((k) => !k.ephemeral && providers.some((p) => p.id === k.embedProviderId && p.enabled));
  return last ? { providerId: last.embedProviderId, modelId: last.embedModel } : undefined;
}

export const useKnowledge = create<KnowledgeState>((set, get) => {
  const refresh = async (kbId?: string) => {
    try {
      const kbs = await kb.list(true);
      set({ kbs });
      if (kbId && kbs.some((k) => k.id === kbId)) {
        const docs = await kb.listDocuments(kbId);
        set((s) => ({ docs: { ...s.docs, [kbId]: docs } }));
      }
    } catch {
      // keep what we have
    }
  };

  const setProgress = (docId: string, p: DocProgress | undefined) =>
    set((s) => {
      const progress = { ...s.progress };
      if (p) progress[docId] = p;
      else delete progress[docId];
      return { progress };
    });

  /** Embeds the chunks of `kbId` (optionally one document) that have no vector yet. */
  const embedPending = (kbId: string, docId?: string, prepared?: KbChunkText[]) => {
    const gen = generations.get(kbId) ?? 0;
    return enqueue(async () => {
      if ((generations.get(kbId) ?? 0) !== gen) return; // a reindex/update superseded this job
      const ctl = controllers.get(kbId) ?? new AbortController();
      controllers.set(kbId, ctl);
      if (ctl.signal.aborted) return;
      set((s) => ({ busy: { ...s.busy, [kbId]: true } }));
      let chunks: KbChunkText[] = [];
      try {
        const base = get().kbs.find((k) => k.id === kbId) ?? (await kb.list(true)).find((k) => k.id === kbId);
        if (!base) return;
        chunks = prepared ?? (await kb.pendingChunks(kbId, docId));
        if (!chunks.length) return;
        const cfg = useProviders.getState().providers.find((p) => p.id === base.embedProviderId && p.enabled);
        if (!cfg) throw new Error("The embedding provider of this knowledge base is missing or disabled.");
        const apiKey = await apiKeyFor(cfg);

        // Progress per document: chunks already embedded count as done.
        const docs = await kb.listDocuments(kbId);
        set((s) => ({ docs: { ...s.docs, [kbId]: docs } }));
        const pending = new Map<string, number>();
        for (const c of chunks) pending.set(c.docId, (pending.get(c.docId) ?? 0) + 1);
        const prog = new Map<string, DocProgress>();
        for (const [id, n] of pending) {
          const total = docs.find((d) => d.id === id)?.chunkCount ?? n;
          prog.set(id, { done: total - n, total });
          setProgress(id, prog.get(id));
        }

        for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
          if (ctl.signal.aborted) break;
          const batch = chunks.slice(i, i + EMBED_BATCH);
          const vectors = await embedTexts(cfg, apiKey, base.embedModel, batch.map((c) => documentInput(base.embedModel, c.text, c.heading)), ctl.signal);
          if (ctl.signal.aborted) break;
          await kb.storeEmbeddings(kbId, batch.map((c) => c.id), vectors);
          for (const c of batch) {
            const p = prog.get(c.docId);
            if (p) {
              p.done++;
              setProgress(c.docId, { ...p });
            }
          }
        }
        if (ctl.signal.aborted) {
          for (const id of pending.keys()) await kb.setDocumentStatus(id, "error", "Indexing cancelled").catch(() => {});
        }
      } catch (e) {
        const msg = ctl.signal.aborted ? "Indexing cancelled" : message(e);
        const ids = new Set(chunks.map((c) => c.docId));
        if (docId) ids.add(docId);
        for (const id of ids) await kb.setDocumentStatus(id, "error", msg).catch(() => {});
        if (!ctl.signal.aborted) set({ error: msg });
      } finally {
        for (const c of chunks) setProgress(c.docId, undefined);
        set((s) => {
          const busy = { ...s.busy };
          delete busy[kbId];
          return { busy };
        });
        if (controllers.get(kbId) === ctl && !ctl.signal.aborted) controllers.delete(kbId);
        await refresh(kbId);
      }
    });
  };

  /** Fresh controller for new work on `kbId` (a cancelled one stays cancelled for queued jobs only). */
  const freshController = (kbId: string) => {
    const old = controllers.get(kbId);
    if (!old || old.signal.aborted) {
      controllers.set(kbId, new AbortController());
      generations.set(kbId, (generations.get(kbId) ?? 0) + 1);
    }
  };

  const prepareAndEmbed = async (kbId: string, prepare: () => Promise<{ document: KbDocument; chunks: KbChunkText[] }>) => {
    freshController(kbId);
    try {
      const { document, chunks } = await prepare();
      set((s) => ({ docs: { ...s.docs, [kbId]: [...(s.docs[kbId] ?? []), document] } }));
      if (chunks.length) await embedPending(kbId, document.id, chunks);
      else await refresh(kbId);
    } catch (e) {
      set({ error: message(e) });
      await refresh(kbId);
    }
  };

  const persistChat = async (ids: string[]) => {
    const { chatId } = get();
    set({ chatKbIds: ids });
    if (chatId) {
      try {
        await kb.conversationSet(chatId, ids);
      } catch (e) {
        set({ error: message(e) });
      }
      // Detached temporary KBs are deleted by Rust.
      await refresh();
    }
  };

  return {
    kbs: [],
    docs: {},
    progress: {},
    busy: {},
    loaded: false,
    chatId: null,
    chatKbIds: [],

    async load() {
      try {
        set({ kbs: await kb.list(true), loaded: true });
      } catch (e) {
        set({ loaded: true, error: message(e) });
      }
    },

    async loadDocs(kbId) {
      try {
        const docs = await kb.listDocuments(kbId);
        set((s) => ({ docs: { ...s.docs, [kbId]: docs } }));
      } catch (e) {
        set({ error: message(e) });
      }
    },

    async create(name, providerId, modelId) {
      const created = await kb.create(name.trim() || "Knowledge base", providerId, modelId, false);
      set((s) => ({ kbs: [...s.kbs, created], docs: { ...s.docs, [created.id]: [] } }));
      void useSettings.getState().update({ knowledge: { defaultEmbed: { providerId, modelId } } });
      return created;
    },

    async update(id, name, providerId, modelId) {
      const old = get().kbs.find((k) => k.id === id);
      try {
        const updated = await kb.update(id, name.trim() || old?.name || "Knowledge base", providerId, modelId);
        set((s) => ({ kbs: s.kbs.map((k) => (k.id === id ? updated : k)) }));
        if (old && (old.embedProviderId !== providerId || old.embedModel !== modelId)) {
          void useSettings.getState().update({ knowledge: { defaultEmbed: { providerId, modelId } } });
          get().cancel(id);
          freshController(id);
          await get().loadDocs(id);
          await embedPending(id);
        }
      } catch (e) {
        set({ error: message(e) });
      }
    },

    async remove(id) {
      get().cancel(id);
      generations.delete(id);
      try {
        await kb.delete(id);
      } catch (e) {
        set({ error: message(e) });
      }
      set((s) => {
        const docs = { ...s.docs };
        delete docs[id];
        return { kbs: s.kbs.filter((k) => k.id !== id), docs, chatKbIds: s.chatKbIds.filter((x) => x !== id) };
      });
    },

    async addFiles(kbId, paths) {
      await Promise.all(paths.map((path) => prepareAndEmbed(kbId, () => kb.prepareDocument(kbId, path))));
    },

    async addText(kbId, name, text) {
      await prepareAndEmbed(kbId, () => kb.prepareText(kbId, name, text));
    },

    async removeDocument(kbId, docId) {
      try {
        await kb.deleteDocument(docId);
      } catch (e) {
        set({ error: message(e) });
      }
      setProgress(docId, undefined);
      await refresh(kbId);
    },

    async reindex(kbId) {
      get().cancel(kbId);
      try {
        await kb.resetEmbeddings(kbId);
      } catch (e) {
        set({ error: message(e) });
        return;
      }
      freshController(kbId);
      await refresh(kbId);
      await embedPending(kbId);
    },

    async resume(kbId, docId) {
      freshController(kbId);
      if (docId) await kb.setDocumentStatus(docId, "indexing").catch(() => {});
      await refresh(kbId);
      await embedPending(kbId, docId);
    },

    cancel(kbId) {
      controllers.get(kbId)?.abort();
    },

    async syncChat(chatId) {
      if (chatId === get().chatId) return;
      if (!chatId) {
        set({ chatId: null, chatKbIds: [] });
        return;
      }
      set({ chatId, chatKbIds: [] });
      try {
        const ids = await kb.conversationList(chatId);
        if (get().chatId === chatId) set({ chatKbIds: ids });
      } catch {
        // no knowledge then
      }
    },

    async setChatKbs(ids) {
      await persistChat([...new Set(ids)]);
    },

    async toggleChatKb(id) {
      const ids = get().chatKbIds;
      await persistChat(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
    },

    async adoptDraft(conversationId) {
      const { chatId, chatKbIds } = get();
      if (chatId !== null) return;
      set({ chatId: conversationId });
      if (chatKbIds.length) await kb.conversationSet(conversationId, chatKbIds).catch((e) => set({ error: message(e) }));
    },

    async indexAttachment(part, path) {
      const target = defaultEmbedTarget(get().kbs);
      if (!target) throw new Error("Choose an embedding model first: create a knowledge base in Settings → Knowledge.");
      const temp = await kb.create(part.name, target.providerId, target.modelId, true);
      set((s) => ({ kbs: [...s.kbs, temp], docs: { ...s.docs, [temp.id]: [] } }));
      await persistChat([...get().chatKbIds, temp.id]);
      void prepareAndEmbed(temp.id, () => (path ? kb.prepareDocument(temp.id, path) : kb.prepareText(temp.id, part.name, part.text)));
    },

    clearError() {
      set({ error: undefined });
    },
  };
});
