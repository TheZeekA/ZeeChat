// Active conversation: messages, streaming state, send/stop/regenerate/edit.

import { create } from "zustand";
import { nanoid } from "nanoid";
import { db, secrets, toAppError } from "../engine/ipc";
import { getAdapter } from "../engine/providers";
import { requestParams } from "../engine/params";
import { runTurn } from "../engine/runner";
import { summarizeMessages } from "../engine/summarize";
import { generateTitle } from "../engine/title";
import { canTokenize, exactCounter, primeTokenCounts } from "../engine/tokenize";
import { enabledTools } from "../engine/tools/registry";
import type { Conversation, Message, Part, ProviderConfig } from "../engine/types";
import { useConversations } from "./conversations";
import { secretKeyFor, useProviders } from "./providers";
import { useSettings } from "./settings";

const PERSIST_INTERVAL_MS = 250;

interface ChatState {
  activeId: string | null;
  messages: Message[];
  streaming: boolean;
  error?: string;
  /** Chat settings picked before the first message of a new chat; applied when it is created. */
  draft: ChatDraft;
  open(id: string): Promise<void>;
  newChat(): void;
  send(text: string, attachments: Part[]): Promise<void>;
  stop(): void;
  regenerate(messageId: string): Promise<void>;
  edit(messageId: string, text: string): Promise<void>;
  /** "Keep in context": toggles meta.pinned so the overflow policy never drops the message. */
  togglePin(messageId: string): Promise<void>;
  clearError(): void;
  setDraft(draft: ChatDraft): void;
}

export type ChatDraft = Pick<Conversation, "systemPrompt" | "params">;

let controller: AbortController | null = null;

/** Resolves the provider + model for a conversation (falls back to the first enabled provider/model). */
function resolveTarget(conv: Conversation | undefined): { cfg: ProviderConfig; modelId: string } | undefined {
  const providers = useProviders.getState().providers.filter((p) => p.enabled);
  const settings = useSettings.getState().settings;
  const byId = (id?: string) => providers.find((p) => p.id === id);
  const cfg = byId(conv?.providerId) ?? byId(settings.defaultProviderId) ?? providers.find((p) => p.models.length) ?? providers[0];
  if (!cfg) return undefined;
  const wanted = conv?.providerId === cfg.id ? conv.modelId : cfg.id === settings.defaultProviderId ? settings.defaultModelId : undefined;
  const modelId = wanted || cfg.models[0]?.id;
  if (!modelId) return undefined;
  return { cfg, modelId };
}

export const useChat = create<ChatState>((set, get) => {
  /** Runs one assistant turn for the active conversation with the given history. */
  const runFor = async (conv: Conversation, history: Message[]) => {
    const target = resolveTarget(conv);
    if (!target) {
      set({ error: "No provider or model is configured. Add one in Settings → Providers.", streaming: false });
      return;
    }
    if (conv.providerId !== target.cfg.id || conv.modelId !== target.modelId) {
      await useConversations.getState().setModel(conv.id, target.cfg.id, target.modelId);
      conv = { ...conv, providerId: target.cfg.id, modelId: target.modelId };
    }

    // Pre-v2 local OpenAI-compatible providers: detect llama.cpp/LM Studio for later turns (fire-and-forget).
    useProviders.getState().ensureFlavor(target.cfg.id);

    const settings = useSettings.getState().settings;
    const apiKey = target.cfg.hasApiKey ? ((await secrets.get(secretKeyFor(target.cfg.id))) ?? undefined) : undefined;
    const { cfg, modelId } = target;
    const adapter = getAdapter(cfg.kind);
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    set({ streaming: true, error: undefined });

    let lastPersist = 0;
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    const inserted = new Set<string>();

    const upsert = (m: Message) => {
      set((s) => {
        const idx = s.messages.findIndex((x) => x.id === m.id);
        const copy = { ...m, parts: m.parts.map((p) => ({ ...p })), meta: m.meta ? { ...m.meta } : undefined };
        if (idx === -1) return { messages: [...s.messages, copy] };
        const next = s.messages.slice();
        next[idx] = copy;
        return { messages: next };
      });
    };

    // Inserts a message the first time it is seen, updates it afterwards (assistant and tool messages alike).
    const persistMessage = async (m: Message) => {
      const snapshot = { ...m, parts: m.parts.map((p) => ({ ...p })) };
      if (!inserted.has(m.id)) {
        inserted.add(m.id);
        await db.appendMessage(snapshot);
      } else {
        await db.updateMessage(snapshot);
      }
    };

    try {
      await runTurn({
        adapter,
        cfg,
        apiKey,
        settings,
        conv,
        messages: history,
        tools: enabledTools(settings),
        signal,
        countTokens: canTokenize(cfg)
          ? async (msgs) => {
              await primeTokenCounts(cfg, apiKey, modelId, msgs, signal);
              return canTokenize(cfg) ? exactCounter(cfg, modelId) : undefined;
            }
          : undefined,
        // Summaries use the chat's own model for now (Phase 3 adds a utility-model setting).
        summarize: (msgs, previous, sig, maxTokens) => {
          const { numCtx, keepAlive, reasoning } = requestParams(cfg, modelId, settings, conv);
          return summarizeMessages({ adapter, cfg, apiKey, modelId, params: { numCtx, keepAlive, reasoning } }, msgs, previous, sig, maxTokens);
        },
        onSummary: (summary) => useConversations.getState().setContextSummary(conv.id, summary),
        onAssistant: (m) => {
          if (get().activeId !== conv.id) return;
          upsert(m);
          const now = Date.now();
          if (now - lastPersist >= PERSIST_INTERVAL_MS) {
            lastPersist = now;
            void persistMessage(m).catch(() => {});
          } else if (!persistTimer) {
            persistTimer = setTimeout(() => {
              persistTimer = undefined;
              lastPersist = Date.now();
              void persistMessage(m).catch(() => {});
            }, PERSIST_INTERVAL_MS);
          }
        },
        onToolMessage: (m) => {
          if (get().activeId === conv.id) upsert(m);
        },
        persist: async (m) => {
          if (persistTimer) {
            clearTimeout(persistTimer);
            persistTimer = undefined;
          }
          await persistMessage(m);
        },
      });
      void useConversations.getState().touch(conv.id);
    } catch (e) {
      set({ error: toAppError(e).message });
    } finally {
      if (controller?.signal === signal) controller = null;
      set({ streaming: false });
    }
  };

  const maybeTitle = (conv: Conversation, firstUserText: string) => {
    if (conv.title !== "New chat" || !firstUserText.trim()) return;
    const target = resolveTarget(conv);
    if (!target) return;
    void (async () => {
      const apiKey = target.cfg.hasApiKey ? ((await secrets.get(secretKeyFor(target.cfg.id))) ?? undefined) : undefined;
      const current = useConversations.getState().find(conv.id) ?? conv;
      const { numCtx, keepAlive } = requestParams(target.cfg, target.modelId, useSettings.getState().settings, current);
      const title = await generateTitle(
        getAdapter(target.cfg.kind),
        target.cfg,
        apiKey,
        target.modelId,
        firstUserText,
        new AbortController().signal,
        { numCtx, keepAlive },
      );
      const latest = useConversations.getState().find(conv.id);
      if (latest && latest.title === "New chat") await useConversations.getState().rename(conv.id, title);
    })().catch(() => {});
  };

  return {
    activeId: null,
    messages: [],
    streaming: false,
    error: undefined,
    draft: {},

    async open(id) {
      if (get().streaming) get().stop();
      set({ activeId: id, messages: [], error: undefined });
      try {
        const messages = await db.listMessages(id);
        if (get().activeId === id) set({ messages });
      } catch (e) {
        set({ error: toAppError(e).message });
      }
    },

    newChat() {
      if (get().streaming) get().stop();
      set({ activeId: null, messages: [], error: undefined, draft: {} });
    },

    async send(text, attachments) {
      const trimmed = text.trim();
      if (!trimmed && attachments.length === 0) return;
      if (get().streaming) return;

      let conv = get().activeId ? useConversations.getState().find(get().activeId!) : undefined;
      if (!conv) {
        const target = resolveTarget(undefined);
        if (!target) {
          set({ error: "No provider or model is configured. Add one in Settings → Providers." });
          return;
        }
        conv = await useConversations.getState().create(target.cfg.id, target.modelId, get().draft);
        set({ activeId: conv.id, messages: [], draft: {} });
      }

      const parts: Part[] = [];
      if (trimmed) parts.push({ type: "text", text: trimmed });
      parts.push(...attachments);
      const user: Message = { id: nanoid(), conversationId: conv.id, role: "user", parts, createdAt: Date.now() };
      set((s) => ({ messages: [...s.messages, user], error: undefined }));
      try {
        await db.appendMessage(user);
      } catch (e) {
        set({ error: toAppError(e).message });
        return;
      }

      const isFirst = get().messages.filter((m) => m.role === "user").length === 1;
      await runFor(conv, get().messages);
      if (isFirst) maybeTitle(conv, trimmed);
    },

    stop() {
      controller?.abort();
    },

    async regenerate(messageId) {
      const { activeId, messages } = get();
      if (!activeId || get().streaming) return;
      const conv = useConversations.getState().find(activeId);
      if (!conv) return;
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;
      // Regenerate from the assistant message: keep everything before it.
      const keep = messages.slice(0, idx);
      await db.deleteMessagesFrom(activeId, messageId);
      set({ messages: keep });
      await runFor(conv, keep);
    },

    async edit(messageId, text) {
      const { activeId, messages } = get();
      if (!activeId || get().streaming) return;
      const conv = useConversations.getState().find(activeId);
      if (!conv) return;
      const idx = messages.findIndex((m) => m.id === messageId && m.role === "user");
      if (idx === -1) return;
      const old = messages[idx];
      const nonText = old.parts.filter((p) => p.type !== "text");
      const parts: Part[] = [{ type: "text", text: text.trim() }, ...nonText];
      const replaced: Message = { ...old, id: nanoid(), parts, createdAt: Date.now() };
      await db.deleteMessagesFrom(activeId, messageId);
      const keep = [...messages.slice(0, idx), replaced];
      set({ messages: keep });
      await db.appendMessage(replaced);
      await runFor(conv, keep);
    },

    async togglePin(messageId) {
      const m = get().messages.find((x) => x.id === messageId);
      if (!m) return;
      const { pinned: _old, ...rest } = m.meta ?? {};
      const meta = m.meta?.pinned ? rest : { ...rest, pinned: true };
      const next: Message = { ...m, meta: Object.keys(meta).length ? meta : undefined };
      set((s) => ({ messages: s.messages.map((x) => (x.id === messageId ? next : x)) }));
      try {
        await db.updateMessage(next);
      } catch (e) {
        set((s) => ({ messages: s.messages.map((x) => (x.id === messageId ? m : x)), error: toAppError(e).message }));
      }
    },

    setDraft(draft) {
      set({ draft });
    },

    clearError() {
      set({ error: undefined });
    },
  };
});
