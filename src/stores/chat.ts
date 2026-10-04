// Active conversation: the message tree, its visible branch, streaming state, and the actions on it
// (send/stop/regenerate/edit/continue, branch switching and deletion).

import { create } from "zustand";
import { nanoid } from "nanoid";
import { db, kb, secrets, toAppError } from "../engine/ipc";
import { retrieve } from "../engine/rag";
import { canContinue, getAdapter, isLocalProvider } from "../engine/providers";
import { endReasoning, reasoningControlSupported } from "../engine/providers/openai";
import { requestParams } from "../engine/params";
import { runTurn, type LiveState, type RunnerDeps } from "../engine/runner";
import { summarizeMessages, type SummaryTarget } from "../engine/summarize";
import { utilityTarget } from "../engine/utility";
import { generateTitle } from "../engine/title";
import { canTokenize, exactCounter, primeTokenCounts } from "../engine/tokenize";
import { enabledTools } from "../engine/tools/registry";
import { prepareSlot, saveSlot, slotCacheEnabled } from "../engine/slots";
import {
  branchInfo,
  buildTree,
  latestLeaf,
  leafAfterDelete,
  pathTo,
  regenerateAnchor,
  resolveLeaf,
  siblingsOf,
  subtreeIds,
  type BranchInfo,
} from "../engine/tree";
import type { Conversation, Message, Part, ProviderConfig } from "../engine/types";
import { useConversations } from "./conversations";
import { useKnowledge } from "./knowledge";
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
  /** The provider can continue a partial reply (Answer-now fallback: stop, then continue without thinking). */
  canContinue?: boolean;
}

/** Options for a reply run (Phases 5/9 reuse these through `regenerate`). */
export interface ReplyOptions {
  /** "Start reply with…": assistant prefill (ignored when the provider can't continue). */
  prefill?: string;
  /** Run on this provider/model instead of the chat's (the chat's own model is left unchanged). */
  target?: { providerId: string; modelId: string };
}

interface ChatState {
  activeId: string | null;
  /** The visible branch: root → active leaf. What the UI renders and the runner receives. */
  messages: Message[];
  /** Every message of the conversation (all branches). */
  nodes: Message[];
  /** Leaf of the visible branch. */
  leafId?: string;
  /** Sibling navigation for the messages on the visible branch that have siblings. */
  branches: Record<string, BranchInfo>;
  streaming: boolean;
  /** Transient state of the running reply. */
  live?: ChatLive;
  error?: string;
  /** Chat settings picked before the first message of a new chat; applied when it is created. */
  draft: ChatDraft;
  open(id: string): Promise<void>;
  newChat(): void;
  send(text: string, attachments: Part[], opts?: Pick<ReplyOptions, "prefill">): Promise<void>;
  stop(): void;
  /**
   * Ends the model's reasoning so it starts answering: llama.cpp's reasoning control when available,
   * else (providers that can continue) stop, then continue the same reply without thinking.
   */
  answerNow(): Promise<void>;
  /** New sibling reply to the user message that prompted `messageId` (earlier replies are kept). */
  regenerate(messageId: string, opts?: ReplyOptions): Promise<void>;
  /** New sibling user message with `text` (attachments kept), then a reply to it. */
  edit(messageId: string, text: string): Promise<void>;
  /** Continues the partial assistant reply at the end of the visible branch (providers where `canContinue`). */
  continueMessage(messageId: string, opts?: { noThink?: boolean }): Promise<void>;
  /** Shows a sibling branch of `messageId`: -1/+1 = previous/next, or a sibling id. Lands on its latest leaf. */
  switchBranch(messageId: string, to: -1 | 1 | string): Promise<void>;
  /** Deletes `messageId` and everything below it. */
  deleteBranch(messageId: string): Promise<void>;
  /** "Keep in context": toggles meta.pinned so the overflow policy never drops the message. */
  togglePin(messageId: string): Promise<void>;
  clearError(): void;
  setDraft(draft: ChatDraft): void;
}

export type ChatDraft = Pick<Conversation, "systemPrompt" | "params">;

let controller: AbortController | null = null;
/** Target of the running reply, for "Answer now". */
let liveTarget: { cfg: ProviderConfig; apiKey?: string; modelId: string } | null = null;
/** Set by the Answer-now fallback: once this run has stopped, continue the reply without thinking. */
let answerNowAfter: AbortSignal | null = null;
/** Last chat that ran on a llama.cpp server with slot persistence: its cache is saved when the user leaves it. */
let slotRun: { cfg: ProviderConfig; apiKey?: string; convId: string } | null = null;

/** Leaving a chat (opening another / a new one): save its llama.cpp slot cache in the background. */
function leaveSlot(nextId: string | null) {
  const run = slotRun;
  if (!run || run.convId === nextId) return;
  slotRun = null;
  void saveSlot(run.cfg, run.apiKey, run.convId).catch(() => {});
}

/** provider::model → when a reply from it last finished (this session). */
const lastUsed = new Map<string, number>();

const apiKeyFor = async (cfg: ProviderConfig) => (cfg.hasApiKey ? ((await secrets.get(secretKeyFor(cfg.id))) ?? undefined) : undefined);

/** State showing `leafId`'s branch of `nodes` (falls back to the latest activity when it is unknown). */
function view(nodes: Message[], leafId: string | undefined) {
  const tree = buildTree(nodes);
  const leaf = resolveLeaf(tree, leafId);
  const messages = pathTo(tree, leaf);
  return { nodes, leafId: leaf, messages, branches: branchInfo(tree, messages) };
}

const saveLeaf = (conversationId: string, leafId: string | undefined) => db.setActiveLeaf(conversationId, leafId ?? null).catch(() => {});

const clone = (m: Message): Message => ({ ...m, parts: m.parts.map((p) => ({ ...p })), meta: m.meta ? { ...m.meta } : undefined });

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

/** Retrieval over the chat's knowledge bases (undefined when none are attached). */
async function knowledgeRetriever(conversationId: string): Promise<RunnerDeps["retrieve"]> {
  const ids = await kb.conversationList(conversationId).catch(() => [] as string[]);
  if (!ids.length) return undefined;
  const kbs = (await kb.list(true).catch(() => [])).filter((k) => ids.includes(k.id));
  if (!kbs.length) return undefined;
  return (query, maxTokens, signal) =>
    retrieve(
      query,
      maxTokens,
      {
        kbs,
        providers: useProviders.getState().providers,
        settings: useSettings.getState().settings.knowledge,
        apiKeyFor,
        search: kb.search,
      },
      signal,
    );
}

export { isLocalProvider };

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

/**
 * What the chat's provider supports, for the UI: `canContinue` (Continue button, "Start reply with…"),
 * `local` (edits of earlier messages make a local server re-process the prompt from there).
 */
export function chatCapabilities(conversationId: string | null): { canContinue: boolean; local: boolean } {
  const conv = conversationId ? useConversations.getState().find(conversationId) : undefined;
  const target = resolveTarget(conv);
  return { canContinue: !!target && canContinue(target.cfg), local: !!target && isLocalProvider(target.cfg) };
}

export const useChat = create<ChatState>((set, get) => {
  /**
   * Runs one assistant turn for the active conversation with the given linear history (the visible branch
   * up to the prompting message). New messages hang below the history's last message and become the leaf.
   */
  const runFor = async (
    conv: Conversation,
    history: Message[],
    opts: ReplyOptions & { continueFrom?: Message; noThink?: boolean } = {},
  ): Promise<void> => {
    const override = opts.target
      ? useProviders.getState().providers.find((p) => p.id === opts.target!.providerId && p.enabled)
      : undefined;
    const target = override ? { cfg: override, modelId: opts.target!.modelId } : resolveTarget(conv);
    if (!target) {
      set({ error: "No provider or model is configured. Add one in Settings → Providers.", streaming: false });
      return;
    }
    if (override) {
      conv = { ...conv, providerId: target.cfg.id, modelId: target.modelId };
    } else if (conv.providerId !== target.cfg.id || conv.modelId !== target.modelId) {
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
      live: {
        startedAt: Date.now(),
        local,
        maybeLoading: local && canLoad && !warm,
        reasoningControl: reasoningControlSupported(cfg),
        canContinue: canContinue(cfg),
      },
    });

    let lastPersist = 0;
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    // A continued message is already in the database.
    const inserted = new Set<string>(opts.continueFrom ? [opts.continueFrom.id] : []);

    // A new message extends the visible branch (it hangs below the current leaf) and becomes the leaf.
    const upsert = (m: Message) => {
      set((s) => {
        const copy = clone(m);
        const idx = s.nodes.findIndex((x) => x.id === m.id);
        if (idx === -1) return view([...s.nodes, copy], copy.id);
        const nodes = s.nodes.slice();
        nodes[idx] = copy;
        return { nodes, messages: s.messages.map((x) => (x.id === m.id ? copy : x)) };
      });
    };

    // Inserts a message the first time it is seen, updates it afterwards (assistant and tool messages alike).
    const persistMessage = async (m: Message) => {
      const snapshot = { ...m, parts: m.parts.map((p) => ({ ...p })) };
      if (!inserted.has(m.id)) {
        inserted.add(m.id);
        await db.appendMessage(snapshot);
        await saveLeaf(conv.id, m.id);
      } else {
        await db.updateMessage(snapshot);
      }
    };

    // llama.cpp slot persistence: the chat's own slot, its saved cache restored first (never blocks the reply).
    let idSlot: number | undefined;
    if (slotCacheEnabled(cfg, settings)) {
      idSlot = await prepareSlot(cfg, apiKey, conv.id).catch(() => undefined);
      if (idSlot !== undefined) slotRun = { cfg, apiKey, convId: conv.id };
    }

    let final: Message | undefined;
    try {
      final = await runTurn({
        adapter,
        cfg,
        apiKey,
        settings,
        conv,
        messages: history,
        prefill: canContinue(cfg) ? opts.prefill : undefined,
        continueFrom: opts.continueFrom,
        noThink: opts.noThink,
        tools: enabledTools(settings, conv.params?.tools),
        idSlot,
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
        retrieve: await knowledgeRetriever(conv.id),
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
    // Answer-now fallback: the stream was stopped mid-reasoning; continue the reply without thinking.
    if (answerNowAfter === signal) {
      answerNowAfter = null;
      if (final && get().activeId === conv.id) await get().continueMessage(final.id, { noThink: true });
    }
  };

  /** The active conversation, when actions on it are allowed (not while streaming). */
  const activeConv = () => {
    const { activeId, streaming } = get();
    if (!activeId || streaming) return undefined;
    return useConversations.getState().find(activeId);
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
    nodes: [],
    leafId: undefined,
    branches: {},
    streaming: false,
    error: undefined,
    draft: {},

    async open(id) {
      if (get().streaming) get().stop();
      leaveSlot(id);
      set({ activeId: id, ...view([], undefined), error: undefined });
      try {
        const [nodes, stored] = await Promise.all([db.listMessages(id), db.getConversation(id).catch(() => undefined)]);
        const leaf = stored?.activeLeafId ?? useConversations.getState().find(id)?.activeLeafId;
        if (get().activeId === id) set(view(nodes, leaf));
      } catch (e) {
        set({ error: toAppError(e).message });
      }
    },

    newChat() {
      if (get().streaming) get().stop();
      leaveSlot(null);
      set({ activeId: null, ...view([], undefined), error: undefined, draft: {} });
    },

    async send(text, attachments, opts) {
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
        // Knowledge bases picked for the new chat (and attachments indexed into it) are attached now.
        await useKnowledge.getState().adoptDraft(conv.id);
        set({ activeId: conv.id, ...view([], undefined), draft: {} });
      }

      const parts: Part[] = [];
      if (trimmed) parts.push({ type: "text", text: trimmed });
      parts.push(...attachments);
      const parentId = get().leafId;
      const user: Message = { id: nanoid(), conversationId: conv.id, role: "user", parts, createdAt: Date.now(), ...(parentId ? { parentId } : {}) };
      set((s) => ({ ...view([...s.nodes, user], user.id), error: undefined }));
      try {
        await db.appendMessage(user);
        await saveLeaf(conv.id, user.id);
      } catch (e) {
        set({ error: toAppError(e).message });
        return;
      }

      const isFirst = get().messages.filter((m) => m.role === "user").length === 1;
      await runFor(conv, get().messages, { prefill: opts?.prefill });
      // Background tasks start only after the reply finished (a local server would otherwise interleave them).
      if (isFirst) maybeTitle(conv, trimmed);
    },

    stop() {
      controller?.abort();
    },

    async answerNow() {
      const live = get().live;
      const target = liveTarget;
      if (!live || live.answerNowSent || !target) return;
      if (!live.completionId || !live.reasoningControl) {
        // Fallback: stop, then continue the same reply without thinking (see the end of runFor).
        if (!live.canContinue || !controller) return;
        set((s) => (s.live ? { live: { ...s.live, answerNowSent: true } } : {}));
        answerNowAfter = controller.signal;
        controller.abort();
        return;
      }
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

    async regenerate(messageId, opts) {
      const conv = activeConv();
      if (!conv) return;
      let tree = buildTree(get().nodes);
      // Re-run from the prompting user message (past any tool-loop assistant/tool messages).
      const anchor = regenerateAnchor(tree, messageId);
      if (!anchor) return;
      // A failed reply with nothing in it is replaced rather than kept as a branch ("Retry").
      const old = tree.byId.get(messageId);
      const empty = old?.role === "assistant" && !!old.meta?.error && !old.parts.some((p) => p.type === "text" && p.text.trim());
      if (empty && !tree.children.get(messageId)?.length) {
        try {
          await db.deleteSubtree(conv.id, messageId);
          set((s) => view(s.nodes.filter((m) => m.id !== messageId), anchor.id));
          tree = buildTree(get().nodes);
        } catch {
          // kept as a branch then
        }
      }
      set((s) => view(s.nodes, anchor.id));
      await runFor(conv, pathTo(tree, anchor.id), opts);
    },

    async edit(messageId, text) {
      const conv = activeConv();
      if (!conv) return;
      const tree = buildTree(get().nodes);
      const old = tree.byId.get(messageId);
      if (!old || old.role !== "user") return;
      const nonText = old.parts.filter((p) => p.type !== "text");
      const parts: Part[] = [{ type: "text", text: text.trim() }, ...nonText];
      // A sibling of the original: the old branch stays reachable with the ‹ › navigator.
      const sibling: Message = { ...old, id: nanoid(), parts, createdAt: Date.now() };
      const history = [...(old.parentId ? pathTo(tree, old.parentId) : []), sibling];
      set((s) => ({ ...view([...s.nodes, sibling], sibling.id), error: undefined }));
      try {
        await db.appendMessage(sibling);
        await saveLeaf(conv.id, sibling.id);
      } catch (e) {
        set({ error: toAppError(e).message });
        return;
      }
      await runFor(conv, history);
    },

    async continueMessage(messageId, opts) {
      const conv = activeConv();
      if (!conv) return;
      const { leafId, messages } = get();
      const m = messages[messages.length - 1];
      // Only the reply at the end of the visible branch, and not one waiting on tool results.
      if (!m || m.id !== messageId || leafId !== messageId || m.role !== "assistant" || m.parts.some((p) => p.type === "tool_call")) return;
      const target = resolveTarget(conv);
      if (!target || !canContinue(target.cfg)) return;
      await runFor(conv, messages.slice(0, -1), { continueFrom: m, noThink: opts?.noThink });
    },

    async switchBranch(messageId, to) {
      const conv = activeConv();
      if (!conv) return;
      const tree = buildTree(get().nodes);
      const sibs = siblingsOf(tree, messageId);
      const idx = sibs.findIndex((m) => m.id === messageId);
      if (idx === -1) return;
      const target = typeof to === "string" ? sibs.find((m) => m.id === to) : sibs[idx + to];
      if (!target) return;
      set((s) => view(s.nodes, latestLeaf(tree, target.id)));
      await saveLeaf(conv.id, get().leafId);
    },

    async deleteBranch(messageId) {
      const conv = activeConv();
      if (!conv) return;
      const { nodes, leafId } = get();
      const tree = buildTree(nodes);
      const ids = new Set(subtreeIds(tree, messageId));
      if (!ids.size) return;
      const onPath = !!leafId && ids.has(leafId);
      const nextLeaf = onPath ? leafAfterDelete(tree, messageId) : leafId;
      try {
        await db.deleteSubtree(conv.id, messageId);
      } catch (e) {
        set({ error: toAppError(e).message });
        return;
      }
      set((s) => view(s.nodes.filter((m) => !ids.has(m.id)), nextLeaf));
      if (onPath) await saveLeaf(conv.id, get().leafId);
    },

    async togglePin(messageId) {
      const m = get().nodes.find((x) => x.id === messageId);
      if (!m) return;
      const { pinned: _old, ...rest } = m.meta ?? {};
      const meta = m.meta?.pinned ? rest : { ...rest, pinned: true };
      const next: Message = { ...m, meta: Object.keys(meta).length ? meta : undefined };
      const swap = (to: Message) => (x: Message) => (x.id === messageId ? to : x);
      set((s) => ({ nodes: s.nodes.map(swap(next)), messages: s.messages.map(swap(next)) }));
      try {
        await db.updateMessage(next);
      } catch (e) {
        set((s) => ({ nodes: s.nodes.map(swap(m)), messages: s.messages.map(swap(m)), error: toAppError(e).message }));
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
