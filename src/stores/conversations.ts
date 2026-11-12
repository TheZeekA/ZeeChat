import { create } from "zustand";
import { nanoid } from "nanoid";
import { db } from "../engine/ipc";
import { cleanParams } from "../engine/params";
import type { ContextSummary, Conversation, ConversationParams, SearchHit } from "../engine/types";

interface ConversationsState {
  items: Conversation[];
  loaded: boolean;
  load(): Promise<void>;
  /** `init`: chat settings chosen before the first message (system prompt, params) and its project. */
  create(providerId: string, modelId: string, init?: Pick<Conversation, "systemPrompt" | "params" | "projectId">): Promise<Conversation>;
  rename(id: string, title: string): Promise<void>;
  pin(id: string, pinned: boolean): Promise<void>;
  archive(id: string, archived: boolean): Promise<void>;
  setModel(id: string, providerId: string, modelId: string): Promise<void>;
  setSystemPrompt(id: string, systemPrompt: string | undefined): Promise<void>;
  /** Replaces the per-chat overrides (undefined/empty clears them). */
  setParams(id: string, params: ConversationParams | undefined): Promise<void>;
  /** Stores the `summarize` overflow policy's summary, keeping every other per-chat setting. */
  setContextSummary(id: string, summary: ContextSummary | undefined): Promise<void>;
  remove(id: string): Promise<void>;
  touch(id: string, at?: number): Promise<void>;
  search(q: string): Promise<SearchHit[]>;
  find(id: string): Conversation | undefined;
}

export function sortConversations(items: Conversation[]): Conversation[] {
  return [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}

export const useConversations = create<ConversationsState>((set, get) => {
  const patch = async (id: string, changes: Partial<Conversation>, persist = true) => {
    const current = get().items.find((c) => c.id === id);
    if (!current) return;
    const next = { ...current, ...changes };
    set((s) => ({ items: sortConversations(s.items.map((c) => (c.id === id ? next : c))) }));
    if (persist) await db.updateConversation(next);
  };

  return {
    items: [],
    loaded: false,

    async load() {
      try {
        const items = await db.listConversations(true); // archived ones are shown in their own section
        set({ items: sortConversations(items), loaded: true });
      } catch (e) {
        console.error("Failed to load conversations", e);
        set({ loaded: true });
      }
    },

    async create(providerId, modelId, init) {
      const now = Date.now();
      const c: Conversation = {
        id: nanoid(),
        title: "New chat",
        createdAt: now,
        updatedAt: now,
        providerId,
        modelId,
        pinned: false,
        archived: false,
      };
      const systemPrompt = init?.systemPrompt?.trim();
      if (systemPrompt) c.systemPrompt = systemPrompt;
      const params = cleanParams(init?.params);
      if (params) c.params = params;
      if (init?.projectId) c.projectId = init.projectId;
      await db.createConversation(c);
      set((s) => ({ items: sortConversations([c, ...s.items]) }));
      return c;
    },

    rename: (id, title) => patch(id, { title: title.trim() || "New chat" }),
    pin: (id, pinned) => patch(id, { pinned }),
    archive: (id, archived) => patch(id, { archived }),
    setModel: (id, providerId, modelId) => patch(id, { providerId, modelId }),
    setSystemPrompt: (id, systemPrompt) => patch(id, { systemPrompt: systemPrompt?.trim() || undefined }),
    setParams: (id, params) => patch(id, { params: cleanParams(params) }),
    setContextSummary: (id, summary) => patch(id, { params: cleanParams({ ...get().find(id)?.params, contextSummary: summary }) }),

    async remove(id) {
      await db.deleteConversation(id);
      set((s) => ({ items: s.items.filter((c) => c.id !== id) }));
    },

    // The DB bumps updatedAt itself on append; only the in-memory copy needs refreshing.
    touch: (id, at = Date.now()) => patch(id, { updatedAt: at }, false),

    async search(q) {
      const query = q.trim();
      if (!query) return [];
      return db.searchConversations(query);
    },

    find(id) {
      return get().items.find((c) => c.id === id);
    },
  };
});
