// Active conversation: the message tree, its visible branch, streaming state, and the actions on it
// (send/stop/regenerate/edit/continue, branch switching and deletion). Several replies can stream at
// once (compare mode): each run has its own abort controller and upserts its own messages by id.

import { create } from "zustand";
import { nanoid } from "nanoid";
import { db, kb, secrets, toAppError } from "../engine/ipc";
import { retrieve } from "../engine/rag";
import { combineRetrievers, projectRetriever } from "../engine/projectContext";
import { canContinue, getAdapter, isLocalProvider } from "../engine/providers";
import { endReasoning, reasoningControlSupported } from "../engine/providers/openai";
import { requestParams } from "../engine/params";
import { reasoningBudgetNotice, runTurn, type LiveState, type RunnerDeps } from "../engine/runner";
import type { FileAccessDecision, FileAccessRequest } from "../engine/fileAccess";
import { summarizeMessages, type SummaryTarget } from "../engine/summarize";
import { utilityTarget } from "../engine/utility";
import { generateTitle } from "../engine/title";
import { canTokenize, exactCounter, primeTokenCounts } from "../engine/tokenize";
import { enabledTools } from "../engine/tools/registry";
import { claimSlot, prepareSlot, saveSlot, slotCacheEnabled } from "../engine/slots";
import { comparedParams, compareTargets, runLanes, scheduleLanes } from "../engine/compare";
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
import { useProjects } from "./projects";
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
  /** "May the model look at your existing files?" is waiting for the user (FileAccessCard). */
  fileAccess?: FileAccessRequest;
}

/** Options for a reply run (Phases 5/9 reuse these through `regenerate`). */
export interface ReplyOptions {
  /** "Start reply with…": assistant prefill (ignored when the provider can't continue). */
  prefill?: string;
  /** Run on this provider/model instead of the chat's (the chat's own model is left unchanged). */
  target?: { providerId: string; modelId: string };
}

/** A compare send in progress: one reply per model under `anchorId` (queued runs have no message yet). */
export interface ComparingState {
  groupId: string;
  /** The user message the replies answer. */
  anchorId: string;
  runs: Array<{ providerId: string; modelId: string; label: string; messageId?: string }>;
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
  /** Transient state of the running reply (the chat's own one when several stream). */
  live?: ChatLive;
  /** Transient state of every streaming reply, by assistant message id (compare mode). */
  liveById: Record<string, ChatLive>;
  /** The compare send in progress (cleared when all its replies finished). */
  comparing?: ComparingState;
  error?: string;
  /** Chat settings picked before the first message of a new chat; applied when it is created. */
  draft: ChatDraft;
  open(id: string): Promise<void>;
  /** Starts a new (draft) chat; with `projectId` it is created in that project on first send. */
  newChat(projectId?: string): void;
  /**
   * Sends a user message; with compare models set for the chat, every model answers it (siblings).
   * Returns false when nothing was sent (no text, already streaming, no provider, or the message
   * could not be saved), so the composer can restore the draft.
   */
  send(text: string, attachments: Part[], opts?: Pick<ReplyOptions, "prefill">): Promise<boolean>;
  /** Stops every streaming reply (and drops queued compare runs). */
  stop(): void;
  /** Answers the file-access question of the reply `messageId` (FileAccessCard). */
  answerFileAccess(messageId: string, decision: FileAccessDecision): void;
  /**
   * Ends the model's reasoning so it starts answering: llama.cpp's reasoning control when available,
   * else (providers that can continue) stop, then continue the same reply without thinking.
   * `messageId` picks the streaming reply (default: the chat's own).
   */
  answerNow(messageId?: string): Promise<void>;
  /** New sibling reply to the user message that prompted `messageId` (earlier replies are kept). */
  regenerate(messageId: string, opts?: ReplyOptions): Promise<void>;
  /** Compare view: another reply from the model that wrote `messageId`, added to its compare group (the leaf stays). */
  regenerateCompared(messageId: string): Promise<void>;
  /** New sibling user message with `text` (attachments kept), then a reply to it. */
  edit(messageId: string, text: string): Promise<void>;
  /** Continues the partial assistant reply at the end of the visible branch (providers where `canContinue`). */
  continueMessage(messageId: string, opts?: { noThink?: boolean; notices?: string[] }): Promise<void>;
  /** Shows a sibling branch of `messageId`: -1/+1 = previous/next, or a sibling id. Lands on its latest leaf. */
  switchBranch(messageId: string, to: -1 | 1 | string): Promise<void>;
  /** Compare mode "Keep this one": shows this reply's branch and ends the side-by-side view for its group. */
  keepReply(messageId: string): Promise<void>;
  /** Deletes `messageId` and everything below it. */
  deleteBranch(messageId: string): Promise<void>;
  /** "Keep in context": toggles meta.pinned so the overflow policy never drops the message. */
  togglePin(messageId: string): Promise<void>;
  clearError(): void;
  setDraft(draft: ChatDraft): void;
}

export type ChatDraft = Pick<Conversation, "systemPrompt" | "params" | "projectId">;

/** One streaming reply. */
interface Run {
  controller: AbortController;
  /** For "Answer now". */
  target: { cfg: ProviderConfig; apiKey?: string; modelId: string };
  /** The chat's own reply: its new messages become the visible branch's leaf. Compared replies don't. */
  primary: boolean;
  /** The assistant message it streams into (once created). */
  messageId?: string;
  live: ChatLive;
  /** Set by the Answer-now fallback: once this run has stopped, continue the reply without thinking. */
  answerNowAfter?: boolean;
  /** Answer now was pressed by the model's reasoning budget: the continued reply keeps saying so. */
  budgetNotice?: string;
  /** Answers the open file-access question (set while one is waiting). */
  answerFileAccess?: (d: FileAccessDecision) => void;
}

const runs = new Set<Run>();
/** The compare send in progress: aborting it drops its queued runs. */
let batch: AbortController | null = null;
/** A send is between its guard check and its run registering (the awaits while the user message is
 *  persisted). `streaming` only turns on once the run registers, so this flag closes that window
 *  for the send guard — a double-click on Send must not start two replies. */
let pendingSend = false;
/** Last chat that ran on a llama.cpp server with slot persistence: its cache is saved when the user leaves it. */
let slotRun: { cfg: ProviderConfig; apiKey?: string; convId: string; modelId?: string } | null = null;

/** Leaving a chat (opening another / a new one): save its llama.cpp slot cache in the background. */
function leaveSlot(nextId: string | null) {
  const run = slotRun;
  if (!run || run.convId === nextId) return;
  slotRun = null;
  void saveSlot(run.cfg, run.apiKey, run.convId, run.modelId).catch(() => {});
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
  // A model can disappear (renamed, deleted, provider refresh). Never keep sending its stale id:
  // fall back to one the provider still lists and let runFor persist the correction.
  const modelId = wanted && cfg.models.some((m) => m.id === wanted) ? wanted : cfg.models[0]?.id;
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
  return { canContinue: !!target && canContinue(target.cfg, target.modelId), local: !!target && isLocalProvider(target.cfg) };
}

/**
 * The assistant reply on the visible branch that is streaming (call while streaming): one with live state,
 * else the last one after the last user message. After a tool round the leaf is a tool message, not it.
 */
export function streamingReplyId(messages: Message[], liveById: Record<string, unknown>): string | undefined {
  let fallback: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") break;
    if (m.role !== "assistant") continue;
    if (liveById[m.id]) return m.id;
    fallback ??= m.id;
  }
  return fallback;
}

export const useChat = create<ChatState>((set, get) => {
  /** Something is still streaming (or queued in a compare send). */
  const busy = () => runs.size > 0 || batch !== null;

  /** Updates a run's transient state (and the store's copies of it). */
  const setRunLive = (run: Run, live: ChatLive) => {
    run.live = live;
    set((s) => ({
      ...(run.primary ? { live } : {}),
      ...(run.messageId ? { liveById: { ...s.liveById, [run.messageId]: live } } : {}),
    }));
  };

  /**
   * "Answer now" for one run: llama.cpp's reasoning control ends the thinking in place; otherwise (or when the
   * server turns out not to support it) the run is stopped and the reply continued without thinking.
   */
  const pressAnswerNow = async (run: Run): Promise<void> => {
    if (run.live.answerNowSent) return;
    const live = run.live;
    if (!live.completionId || !live.reasoningControl) {
      // Fallback: stop, then continue the same reply without thinking (see the end of runFor).
      if (!live.canContinue) return;
      setRunLive(run, { ...live, answerNowSent: true });
      run.answerNowAfter = true;
      run.controller.abort();
      return;
    }
    const id = live.completionId;
    setRunLive(run, { ...live, answerNowSent: true });
    const { target } = run;
    const r = await endReasoning(target.cfg, target.apiKey, id, target.modelId);
    if (!runs.has(run) || run.live.completionId !== id) return;
    if (r === "unsupported") {
      // Not available after all: fall back to stop-then-continue.
      setRunLive(run, { ...run.live, reasoningControl: false, answerNowSent: false });
      await pressAnswerNow(run);
    } else if (r === "failed") setRunLive(run, { ...run.live, answerNowSent: false });
  };

  /**
   * Runs one assistant turn for the active conversation with the given linear history (the visible branch
   * up to the prompting message). New messages hang below the history's last message; those of the
   * primary run (the default) become the leaf, those of a compared run (`primary: false`) don't.
   */
  const runFor = async (
    conv: Conversation,
    history: Message[],
    opts: ReplyOptions & {
      continueFrom?: Message;
      noThink?: boolean;
      notices?: string[];
      primary?: boolean;
      /** Compare send: the group id stamped on the reply. */
      compareGroup?: string;
      /** The compare send this run belongs to (aborting it cancels the run before it starts). */
      batchSignal?: AbortSignal;
      /** Called once with the id of the reply this run streams into. */
      onReply?(id: string): void;
    } = {},
  ): Promise<void> => {
    const primary = opts.primary ?? true;
    const override = opts.target
      ? useProviders.getState().providers.find((p) => p.id === opts.target!.providerId && p.enabled)
      : undefined;
    const target = override ? { cfg: override, modelId: opts.target!.modelId } : resolveTarget(conv);
    if (!target) {
      set({ error: "No provider or model is configured. Add one in Settings → Providers.", streaming: busy() });
      return;
    }
    const { cfg, modelId } = target;
    const usedKey = `${cfg.id}::${modelId}`;
    const local = isLocalProvider(cfg);
    const warm = Date.now() - (lastUsed.get(usedKey) ?? -Infinity) < WARM_MS;
    const canLoad = cfg.kind === "ollama" || (cfg.kind === "openai" && (cfg.flavor === "lmstudio" || cfg.flavor === "llamaswap"));
    // Registered before the first await, so Stop / switching chats / a second click see it right away.
    const run: Run = {
      controller: new AbortController(),
      target: { cfg, modelId },
      primary,
      live: {
        startedAt: Date.now(),
        local,
        maybeLoading: local && canLoad && !warm,
        reasoningControl: reasoningControlSupported(cfg, modelId),
        // The Answer-now fallback continues the reply afterwards, which has to wait for every reply to end.
        canContinue: canContinue(cfg, modelId) && !opts.compareGroup,
      },
    };
    // The compare send was stopped while this run was being set up.
    if (opts.batchSignal?.aborted) run.controller.abort();
    runs.add(run);
    const signal = run.controller.signal;
    set({ streaming: true, error: undefined, ...(primary ? { live: run.live } : {}) });
    let final: Message | undefined;
    try {
      if (override) {
        const other = conv.providerId !== cfg.id || conv.modelId !== modelId;
        // Another model keeps its own pinned context window / keep-alive (see comparedParams).
        conv = { ...conv, providerId: cfg.id, modelId, ...(other ? { params: comparedParams(conv.params) } : {}) };
      } else if (conv.providerId !== cfg.id || conv.modelId !== modelId) {
        await useConversations.getState().setModel(conv.id, cfg.id, modelId);
        conv = { ...conv, providerId: cfg.id, modelId };
        if (signal.aborted) return;
      }

      // Pre-v2 local OpenAI-compatible providers: detect llama.cpp/LM Studio for later turns (fire-and-forget).
      useProviders.getState().ensureFlavor(cfg.id);

      const settings = useSettings.getState().settings;
      const apiKey = await apiKeyFor(cfg);
      run.target.apiKey = apiKey;
      if (signal.aborted) return;
      const adapter = getAdapter(cfg.kind);

      let lastPersist = 0;
      let persistTimer: ReturnType<typeof setTimeout> | undefined;
      // A continued message is already in the database.
      const inserted = new Set<string>(opts.continueFrom ? [opts.continueFrom.id] : []);

      // Upserts by id. A new message of the primary run extends the visible branch (it hangs below the
      // current leaf) and becomes the leaf; a compared run's messages are added without moving the leaf.
      const upsert = (m: Message) => {
        set((s) => {
          const copy = clone(m);
          // Streaming updates usually touch the last node; avoid scanning the whole history for it.
          const last = s.nodes.length - 1;
          const idx = last >= 0 && s.nodes[last].id === m.id ? last : s.nodes.findIndex((x) => x.id === m.id);
          if (idx === -1) return view([...s.nodes, copy], primary ? copy.id : s.leafId);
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
          if (primary) await saveLeaf(conv.id, m.id);
        } else {
          await db.updateMessage(snapshot);
        }
      };

      // llama.cpp slot persistence: the chat's own slot, its saved cache restored first (never blocks the reply).
      // Compared replies leave the chat's slot alone.
      let idSlot: number | undefined;
      if (primary && slotCacheEnabled(cfg, settings)) {
        idSlot = await prepareSlot(cfg, apiKey, conv.id, modelId).catch(() => undefined);
        if (idSlot !== undefined) slotRun = { cfg, apiKey, convId: conv.id, modelId };
        if (signal.aborted) return;
      }

      const summaryDeps: Pick<RunnerDeps, "summarize" | "onSummary"> = primary
        ? {
            // Summaries run on the utility model (Settings → General), else the chat's own.
            summarize: async (msgs, previous, sig, maxTokens) => summarizeMessages(await backgroundTarget(cfg, modelId, conv), msgs, previous, sig, maxTokens),
            onSummary: (summary) => useConversations.getState().setContextSummary(conv.id, summary),
          }
        : {}; // once per send: compared replies leave out what doesn't fit instead of summarising again

      const kbRetriever = await knowledgeRetriever(conv.id);
      const retriever = combineRetrievers(conv.projectId ? projectRetriever(conv.projectId, { withKb: !!kbRetriever }) : undefined, kbRetriever);
      if (signal.aborted) return;
      final = await runTurn({
        adapter,
        cfg,
        apiKey,
        settings,
        conv,
        messages: history,
        prefill: canContinue(cfg, modelId) ? opts.prefill : undefined,
        continueFrom: opts.continueFrom,
        noThink: opts.noThink,
        ...(opts.notices?.length ? { notices: opts.notices } : {}),
        tools: enabledTools(settings, conv.params?.tools, { inProject: !!conv.projectId }),
        idSlot,
        signal,
        ...(opts.compareGroup ? { meta: { compareGroup: opts.compareGroup } } : {}),
        countTokens: canTokenize(cfg, modelId)
          ? async (msgs) => {
              await primeTokenCounts(cfg, apiKey, modelId, msgs, signal);
              return canTokenize(cfg, modelId) ? exactCounter(cfg, modelId) : undefined;
            }
          : undefined,
        ...summaryDeps,
        retrieve: retriever,
        // Shapes, decisions and timings only (DevTools, "Verbose" level); tool results are never logged.
        onDiagnostic: (d) => console.debug("[zeechat:tools]", d),
        onThinkOff: (ignored) => void useProviders.getState().noteThinkOff(cfg.id, modelId, ignored).catch(() => {}),
        onThinkLevels: (levels) => void useProviders.getState().noteThinkLevels(cfg.id, modelId, levels).catch(() => {}),
        // The thinking passed the model's reasoning budget: press "Answer now" for the user.
        onReasoningBudget: (budget) => {
          if (!runs.has(run)) return;
          run.budgetNotice = reasoningBudgetNotice(budget);
          void pressAnswerNow(run);
        },
        // "May the model look at your existing files?": shown in the reply until answered; Stop denies it.
        requestFileAccess: (req, sig) =>
          new Promise<FileAccessDecision>((resolve) => {
            const answer = (d: FileAccessDecision) => {
              if (run.answerFileAccess !== answer) return;
              run.answerFileAccess = undefined;
              sig.removeEventListener("abort", onAbort);
              if (runs.has(run)) setRunLive(run, { ...run.live, fileAccess: undefined });
              resolve(d);
            };
            const onAbort = () => answer("deny");
            run.answerFileAccess = answer;
            sig.addEventListener("abort", onAbort, { once: true });
            setRunLive(run, { ...run.live, fileAccess: req });
            if (sig.aborted) onAbort();
          }),
        onFileAccessGranted: () => {
          const current = useConversations.getState().find(conv.id)?.params ?? conv.params;
          void useConversations.getState().setParams(conv.id, { ...current, fileAccess: "allow" }).catch(() => {});
        },
        onLive: (l) => {
          if (!runs.has(run)) return;
          // A new completion id (next tool round) re-enables "Answer now".
          const fresh = l.completionId !== run.live.completionId;
          setRunLive(run, { ...run.live, progress: l.progress, completionId: l.completionId, ...(fresh ? { answerNowSent: false } : {}) });
        },
        onAssistant: (m) => {
          if (get().activeId !== conv.id) return;
          if (!run.messageId) {
            run.messageId = m.id;
            opts.onReply?.(m.id);
            set((s) => ({ liveById: { ...s.liveById, [m.id]: run.live } }));
          }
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
      // Stopping before the first token leaves nothing worth keeping: remove the empty bubble.
      const empty = final;
      if (empty && empty.parts.length === 0 && empty.meta?.finishReason === "aborted" && !empty.meta?.error) {
        await db.deleteSubtree(conv.id, empty.id).catch(() => {});
        if (get().activeId === conv.id) {
          set((s) =>
            primary
              ? view(
                  s.nodes.filter((n) => n.id !== empty.id),
                  empty.parentId ?? undefined,
                )
              : { nodes: s.nodes.filter((n) => n.id !== empty.id) },
          );
          if (primary) await saveLeaf(conv.id, empty.parentId ?? undefined);
        }
      }
      // A summary request earlier in the turn may have marked the slot unknown; the reply refilled it.
      if (idSlot !== undefined) claimSlot(cfg, conv.id, idSlot, modelId);
      void useConversations.getState().touch(conv.id);
    } catch (e) {
      set({ error: toAppError(e).message });
    } finally {
      lastUsed.set(usedKey, Date.now());
      runs.delete(run);
      set((s) => {
        const liveById = { ...s.liveById };
        if (run.messageId) delete liveById[run.messageId];
        return { liveById, streaming: busy(), ...(primary ? { live: undefined } : {}) };
      });
    }
    // Answer-now fallback: the stream was stopped mid-reasoning; continue the reply without thinking.
    if (run.answerNowAfter && final && get().activeId === conv.id) {
      await get().continueMessage(final.id, { noThink: true, ...(run.budgetNotice ? { notices: [run.budgetNotice] } : {}) });
    }
  };

  /**
   * Compare send: the chat's own model and every compared model answer `history` (sibling replies under
   * its last message, stamped with one compare group). Local models on the same host run one after
   * another (they share its VRAM); everything else runs in parallel. The leaf stays on the chat's reply.
   */
  const runCompare = async (
    conv: Conversation,
    history: Message[],
    primary: { cfg: ProviderConfig; modelId: string },
    others: Array<{ cfg: ProviderConfig; modelId: string }>,
    prefill: string | undefined,
  ) => {
    const groupId = nanoid();
    const label = (t: { cfg: ProviderConfig; modelId: string }) => t.cfg.models.find((m) => m.id === t.modelId)?.label ?? t.modelId;
    const all = [{ ...primary, primary: true }, ...others.map((t) => ({ ...t, primary: false }))].map((t, i) => ({ ...t, i }));
    const controller = new AbortController();
    batch = controller;
    set({
      streaming: true,
      error: undefined,
      comparing: {
        groupId,
        anchorId: history[history.length - 1].id,
        runs: all.map((t) => ({ providerId: t.cfg.id, modelId: t.modelId, label: label(t) })),
      },
    });
    const noteReply = (i: number) => (id: string) =>
      set((s) =>
        s.comparing?.groupId === groupId
          ? { comparing: { ...s.comparing, runs: s.comparing.runs.map((r, j) => (j === i ? { ...r, messageId: id } : r)) } }
          : {},
      );
    try {
      await runLanes(
        scheduleLanes(all, (t) => t.cfg),
        async (t) => {
          if (get().activeId !== conv.id) return;
          // A run queued behind another sees what that one changed (a new context summary).
          const fresh = useConversations.getState().find(conv.id) ?? conv;
          await runFor(fresh, history, {
            prefill,
            primary: t.primary,
            compareGroup: groupId,
            batchSignal: controller.signal,
            onReply: noteReply(t.i),
            ...(t.primary ? {} : { target: { providerId: t.cfg.id, modelId: t.modelId } }),
          });
        },
        controller.signal,
      );
    } finally {
      if (batch === controller) batch = null;
      set((s) => ({ streaming: busy(), comparing: s.comparing?.groupId === groupId ? undefined : s.comparing }));
    }
  };

  /** The active conversation, when actions on it are allowed (not while streaming). */
  const activeConv = () => {
    const { activeId, streaming } = get();
    if (!activeId || streaming || busy()) return undefined;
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
        reasoning: bg.params?.reasoning,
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
    liveById: {},
    comparing: undefined,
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

    newChat(projectId) {
      if (get().streaming) get().stop();
      leaveSlot(null);
      set({ activeId: null, ...view([], undefined), error: undefined, draft: projectId ? { projectId } : {} });
    },

    async send(text, attachments, opts) {
      const trimmed = text.trim();
      if (!trimmed && attachments.length === 0) return false;
      if (get().streaming || pendingSend) return false;
      // The run registers (and `streaming` turns on) only after the user message is persisted; the
      // flag spans the awaits in between so a second send cannot slip through that window.
      pendingSend = true;
      try {
        let conv = get().activeId ? useConversations.getState().find(get().activeId!) : undefined;
        if (!conv) {
          const target = resolveTarget(undefined);
          if (!target) {
            set({ error: "No provider or model is configured. Add one in Settings → Providers." });
            return false;
          }
          try {
            conv = await useConversations.getState().create(target.cfg.id, target.modelId, get().draft);
            // Knowledge bases picked for the new chat (and attachments indexed into it) are attached now.
            await useKnowledge.getState().adoptDraft(conv.id);
            if (conv.projectId) void useProjects.getState().touch(conv.projectId);
          } catch (e) {
            set({ error: toAppError(e).message });
            return false;
          }
          set({ activeId: conv.id, ...view([], undefined), draft: {} });
        }

        const parts: Part[] = [];
        if (trimmed) parts.push({ type: "text", text: trimmed });
        parts.push(...attachments);
        const parentId = get().leafId;
        const user: Message = { id: nanoid(), conversationId: conv.id, role: "user", parts, createdAt: Date.now(), ...(parentId ? { parentId } : {}) };
        set((s) => ({ ...view([...s.nodes, user], user.id), error: undefined }));
        // Read now: after the awaits below another chat may be showing.
        const history = get().messages;
        const isFirst = history.filter((m) => m.role === "user").length === 1;
        try {
          await db.appendMessage(user);
          await saveLeaf(conv.id, user.id);
        } catch (e) {
          // The optimistic user bubble never reached the database: remove it so the restored draft
          // is not duplicated.
          const error = toAppError(e).message;
          set((s) => (get().activeId === conv.id ? { ...view(s.nodes.filter((n) => n.id !== user.id), parentId), error } : { error }));
          return false;
        }
        if (get().activeId !== conv.id) return true;

        const primary = resolveTarget(conv);
        const others = primary
          ? compareTargets(conv.params?.compare, { providerId: primary.cfg.id, modelId: primary.modelId }, useProviders.getState().providers)
          : [];
        if (primary && others.length) await runCompare(conv, history, primary, others, opts?.prefill);
        else await runFor(conv, history, { prefill: opts?.prefill });
        // Background tasks start only after every reply finished (a local server would otherwise interleave them).
        if (isFirst) maybeTitle(conv, trimmed);
        return true;
      } finally {
        pendingSend = false;
        set({ streaming: busy() });
      }
    },

    answerFileAccess(messageId, decision) {
      for (const run of runs) if (run.messageId === messageId) run.answerFileAccess?.(decision);
    },

    stop() {
      batch?.abort();
      for (const run of runs) run.controller.abort();
    },

    async answerNow(messageId) {
      const run = [...runs].find((r) => (messageId ? r.messageId === messageId : r.primary));
      if (run) await pressAnswerNow(run);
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
        // Another click (or chat switch) got in during the delete.
        if (busy() || get().activeId !== conv.id) return;
      }
      set((s) => view(s.nodes, anchor.id));
      await runFor(conv, pathTo(tree, anchor.id), opts);
    },

    async regenerateCompared(messageId) {
      const conv = activeConv();
      if (!conv) return;
      const tree = buildTree(get().nodes);
      const old = tree.byId.get(messageId);
      const group = old?.role === "assistant" ? old.meta?.compareGroup : undefined;
      const anchor = regenerateAnchor(tree, messageId);
      if (!old || !group || !anchor) return;
      // Replies record the model id and the provider's name.
      const providers = useProviders.getState().providers.filter((p) => p.enabled);
      const hasModel = (p: ProviderConfig) => p.models.some((m) => m.id === old.meta?.model);
      const cfg = providers.find((p) => p.name === old.meta?.provider && hasModel(p)) ?? providers.find(hasModel);
      if (!cfg || !old.meta?.model) {
        set({ error: `${old.meta?.model ?? "That model"} is no longer available.` });
        return;
      }
      await runFor(conv, pathTo(tree, anchor.id), { target: { providerId: cfg.id, modelId: old.meta.model }, primary: false, compareGroup: group });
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
      if (busy() || get().activeId !== conv.id) return;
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
      if (!target || !canContinue(target.cfg, target.modelId)) return;
      await runFor(conv, messages.slice(0, -1), { continueFrom: m, noThink: opts?.noThink, notices: opts?.notices });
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

    async keepReply(messageId) {
      const conv = activeConv();
      if (!conv) return;
      const m = get().nodes.find((x) => x.id === messageId);
      if (!m || m.role !== "assistant" || !m.meta?.compareGroup) return;
      const next: Message = { ...m, meta: { ...m.meta, compareKept: true } };
      const swap = (x: Message) => (x.id === messageId ? next : x);
      set((s) => ({ nodes: s.nodes.map(swap), messages: s.messages.map(swap) }));
      await db.updateMessage(next).catch(() => {});
      await get().switchBranch(messageId, messageId);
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
