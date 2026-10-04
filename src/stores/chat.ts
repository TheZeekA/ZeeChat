// Active conversation: messages, streaming state, send/stop/regenerate/edit.

import { create } from "zustand";
import { nanoid } from "nanoid";
import { db, secrets, toAppError } from "../engine/ipc";
import { getAdapter, isLocalUrl } from "../engine/providers";
import { endReasoning, reasoningControlSupported } from "../engine/providers/openai";
import { requestParams } from "../engine/params";
import { runTurn, type LiveState } from "../engine/runner";
import { summarizeMessages, type SummaryTarget } from "../engine/summarize";
import { utilityTarget } from "../engine/utility";
import { generateTitle } from "../engine/title";
import { canTokenize, exactCounter, primeTokenCounts } from "../engine/tokenize";
import { enabledTools } from "../engine/tools/registry";
import type { Conversation, Message, Part, ProviderConfig } from "../engine/types";
import { useConversations } from "./conversations";
import { secretKeyFor, useProviders } from "./providers";
import { useSettings } from "./settings";

const PERSIST_INTERVAL_MS = 250;
/** A local model used within this long is assumed to still be loaded (Ollama's default keep_alive). */
const WARM_MS = 5 * 60_000;

/** Transient state of the running reply (prompt progress, "Answer now"); cleared when it ends. */
export interface ChatLive extends LiveState {
  startedAt: number;
  /** Local server: show "Loading model… / Processing prompt…" while no token has arrived. */
  local: boolean;
  /** The model may have to be loaded first (Ollama / LM Studio, not used recently this session). */
  maybeLoading: boolean;
  /** The server may accept "Answer now" (llama.cpp reasoning control, not known unsupported). */
  reasoningControl: boolean;
  /** "Answer now" was sent for this completion. */
  answerNowSent?: boolean;
}

interface ChatState {
  activeId: string | null;
  messages: Message[];
  streaming: boolean;
  /** Transient state of the running reply. */
  live?: ChatLive;
  error?: string;
  /** Chat settings picked before the first message of a new chat; applied when it is created. */
  draft: ChatDraft;
  open(id: string): Promise<void>;
  newChat(): void;
  send(text: string, attachments: Part[]): Promise<void>;
  stop(): void;
  /** llama.cpp: ends the model's reasoning now so it starts answering. */
  answerNow(): Promise<void>;
  regenerate(messageId: string): Promise<void>;
  edit(messageId: string, text: string): Promise<void>;
  /** "Keep in context": toggles meta.pinned so the overflow policy never drops the message. */
  togglePin(messageId: string): Promise<void>;
  clearError(): void;
  setDraft(draft: ChatDraft): void;
}

export type ChatDraft = Pick<Conversation, "systemPrompt" | "params">;

let controller: AbortController | null = null;
/** Target of the running reply, for "Answer now". */
let liveTarget: { cfg: ProviderConfig; apiKey?: string; modelId: string } | null = null;
/** provider::model → when a reply from it last finished (this session). */
const lastUsed = new Map<string, number>();

const apiKeyFor = async (cfg: ProviderConfig) => (cfg.hasApiKey ? ((await secrets.get(secretKeyFor(cfg.id))) ?? undefined) : undefined);

/**
 * Where background tasks (titles, summaries) run: the utility model when one is set, else the chat's.
 * The chat's own model keeps the chat's num_ctx/keep_alive (Ollama would reload it otherwise).
 */
async function backgroundTarget(cfg: ProviderConfig, modelId: string, conv: Conversation): Promise<SummaryTarget> {
  const settings = useSettings.getState().settings;
  const t = utilityTarget(settings, useProviders.getState().providers, { cfg, modelId });
  const { numCtx, keepAlive, reasoning } = requestParams(t.cfg, t.modelId, settings, t.same ? conv : undefined);
  return { adapter: getAdapter(t.cfg.kind), cfg: t.cfg, apiKey: await apiKeyFor(t.cfg), modelId: t.modelId, params: { numCtx, keepAlive, reasoning } };
}

export const isLocalProvider = (cfg: ProviderConfig) =>
  cfg.kind === "ollama" || (cfg.kind === "openai" && (cfg.flavor === "llamacpp" || cfg.flavor === "lmstudio")) || isLocalUrl(cfg.baseUrl);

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
    const apiKey = await apiKeyFor(target.cfg);
    const { cfg, modelId } = target;
    const adapter = getAdapter(cfg.kind);
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const usedKey = `${cfg.id}::${modelId}`;
    const local = isLocalProvider(cfg);
    const warm = Date.now() - (lastUsed.get(usedKey) ?? -Infinity) < WARM_MS;
    const canLoad = cfg.kind === "ollama" || (cfg.kind === "openai" && cfg.flavor === "lmstudio");
    liveTarget = { cfg, apiKey, modelId };
    set({
      streaming: true,
      error: undefined,
      live: { startedAt: Date.now(), local, maybeLoading: local && canLoad && !warm, reasoningControl: reasoningControlSupported(cfg) },
    });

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
        // Summaries run on the utility model (Settings → General), else the chat's own.
        summarize: async (msgs, previous, sig, maxTokens) =>
          summarizeMessages(await backgroundTarget(cfg, modelId, conv), msgs, previous, sig, maxTokens),
        onSummary: (summary) => useConversations.getState().setContextSummary(conv.id, summary),
        onLive: (l) => {
          if (controller?.signal !== signal) return;
          set((s) => {
            if (!s.live) return {};
            // A new completion id (next tool round) re-enables "Answer now".
            const fresh = l.completionId !== s.live.completionId;
            return { live: { ...s.live, progress: l.progress, completionId: l.completionId, ...(fresh ? { answerNowSent: false } : {}) } };
          });
        },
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
      lastUsed.set(usedKey, Date.now());
      if (controller?.signal === signal) {
        controller = null;
        liveTarget = null;
      }
      set({ streaming: false, live: undefined });
    }
  };

  const maybeTitle = (conv: Conversation, firstUserText: string) => {
    if (conv.title !== "New chat" || !firstUserText.trim()) return;
    const target = resolveTarget(conv);
    if (!target) return;
    void (async () => {
      const current = useConversations.getState().find(conv.id) ?? conv;
      const bg = await backgroundTarget(target.cfg, target.modelId, current);
      const title = await generateTitle(bg.adapter, bg.cfg, bg.apiKey, bg.modelId, firstUserText, new AbortController().signal, {
        numCtx: bg.params?.numCtx,
        keepAlive: bg.params?.keepAlive,
      });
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
      // Background tasks start only after the reply finished (a local server would otherwise interleave them).
      if (isFirst) maybeTitle(conv, trimmed);
    },

    stop() {
      controller?.abort();
    },

    async answerNow() {
      const live = get().live;
      const target = liveTarget;
      if (!live?.completionId || !live.reasoningControl || live.answerNowSent || !target) return;
      const id = live.completionId;
      set((s) => (s.live ? { live: { ...s.live, answerNowSent: true } } : {}));
      const r = await endReasoning(target.cfg, target.apiKey, id, target.modelId);
      set((s) => {
        if (!s.live || s.live.completionId !== id) return {};
        if (r === "unsupported") return { live: { ...s.live, reasoningControl: false } };
        if (r === "failed") return { live: { ...s.live, answerNowSent: false } };
        return {};
      });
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
