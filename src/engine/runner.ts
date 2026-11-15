// The agent loop for one user turn: stream the assistant reply, execute tool calls,
// feed results back, repeat (bounded), and keep the store informed on every update.

import { nanoid } from "nanoid";
import {
  calibrationRatio,
  CONTEXT_OVERFLOW_RE,
  contextBudget,
  countDroppedTurns,
  droppedNotice,
  estimateMessageTokens,
  estimateSystemTokens,
  estimateTokens,
  estimateToolTokens,
  fitToContext,
  overflowPolicyFor,
  planSummary,
  pruneOlderTurnToolResults,
  pruneTurnToolResults,
  scaledCounter,
  summaryAllowance,
  withSummary,
  type TokenCounter,
} from "./context";
import { appendTokens, countTokens, finalizeTokens, supportsLogprobs } from "./logprobs";
import { contextLimitFor, reasoningBudgetSupported, rejectedEffortLevels, requestParams, toolRoundTemperature } from "./params";
import { findPreset } from "./presets";
import { isLlamaServerProvider } from "./flavor";
import { isLocalProvider } from "./providers";
import { EMPTY_REPLY_MESSAGE } from "./providers/common";
import { buildSystemPrompt, stableToolDefinitions, TOOL_GUIDANCE } from "./prompt";
import { retrievalCap, userQueryText, withRetrievedContext, type Retrieval } from "./rag";
import { createToolCallAccumulator, newCallId, type CompletedToolCall } from "./toolArgs";
import {
  callKey,
  collapseToolRounds,
  createRepeatGuard,
  FINALIZE_INSTRUCTION,
  finalizeNotice,
  historyShape,
  isEmptyResult,
  isToolCallText,
  READ_ONLY_LOOKUPS,
  repeatNotice,
  similarNotice,
  toolPairProblems,
  unavailableNotice,
  type FinalizeReason,
  type ToolLoopDiagnostic,
} from "./toolLoop";
import { executeTool, type Tool } from "./tools/registry";
import { FILE_ACCESS_DENIED, fileAccessGateOn, fileAccessNeed, ownFilePaths, type FileAccessDecision, type FileAccessRequest } from "./fileAccess";
import { parseFileToolResult } from "./tools/workspaceFiles";
import { validateArgs } from "./tools/validate";
import type {
  ChatRequest,
  ContextSummary,
  Conversation,
  Message,
  MessageMeta,
  Part,
  ProviderAdapter,
  ProviderConfig,
  Settings,
} from "./types";

/**
 * Inference rounds per turn that may call tools. When they are spent (or the model only repeats earlier
 * lookups) one more request is made with tools disabled, so the turn ends with an answer.
 */
export const MAX_TOOL_ROUNDS = 8;

/** An empty reply that stopped at its output limit (RunnerDeps.retryEmptyReply only). */
export const OUT_OF_TOKENS_MESSAGE =
  "The model used its whole output limit (max_tokens) before writing a reply, usually on thinking. Raise the model's max tokens in the desktop app (Settings → Models), or ask for a smaller step.";

/** Sent once after the tool results when a tool round came back empty (RunnerDeps.retryEmptyReply). */
export const CONTINUE_NOTE = "Please continue: use the tool results above to carry on with the task, or answer if you have what you need.";
/** Rounds with malformed tool calls (bad JSON, unknown tool, invalid arguments) the model may retry per turn. */
export const MAX_TOOL_REPAIRS = 2;
/** Rounds in a row that learn nothing (every call empty, failed or skipped) before the turn is finished. */
export const MAX_STALLED_ROUNDS = 3;
/** The reply of a turn that no longer fits the context window, even with its tool output pruned (pruneToolResults). */
export const CONTEXT_FULL_MESSAGE = "The context window is full. Type /new to continue in a fresh session.";

/** Transient per-stream state for the UI (never persisted). */
export interface LiveState {
  /** Prompt-processing progress until the first token arrives (llama.cpp `return_progress`). */
  progress?: { processed: number; total: number; cached?: number };
  /** The server's id for the running completion (llama.cpp "Answer now"). */
  completionId?: string;
}

export interface RunnerDeps {
  adapter: ProviderAdapter;
  cfg: ProviderConfig;
  apiKey?: string;
  settings: Settings;
  conv: Conversation;
  /**
   * Linear history (the active branch) up to and including the latest user message. The new assistant
   * message's parentId is the last of these; tool messages chain after it.
   */
  messages: Message[];
  /** "Start reply with…": the reply starts with this text, sent as an assistant prefill (canContinue providers). */
  prefill?: string;
  /**
   * Continue this (partial) assistant message instead of starting a new one: its visible text is sent as
   * the prefill and streamed text is appended to it. `messages` must not include it.
   */
  continueFrom?: Message;
  /** Notices the reply starts with (kept from a stopped run that is continued: Answer-now fallback). */
  notices?: string[];
  /** Ask the model not to think (Answer-now fallback); implied whenever a prefill is sent. */
  noThink?: boolean;
  tools: Tool[];
  /** Called with the (mutating) assistant message on creation and after every event. */
  onAssistant(m: Message): void;
  /** Called once per completed tool call with the persisted tool-result message. */
  onToolMessage(m: Message): void;
  persist(m: Message): Promise<void>;
  /** Exact per-message token counts (llama.cpp /tokenize); default: estimates calibrated from usage. */
  countTokens?(messages: Message[]): Promise<TokenCounter | undefined>;
  /**
   * Writes the summary for the `summarize` overflow policy (`previous` = older summary to fold in).
   * Without it that policy behaves like `truncate`.
   */
  summarize?(messages: Message[], previous: string | undefined, signal: AbortSignal, maxTokens: number): Promise<string>;
  /** Persists a new conversation summary (Conversation.params.contextSummary). */
  onSummary?(summary: ContextSummary): Promise<void> | void;
  /** Transient stream state (prompt progress, completion id) whenever it changes. */
  onLive?(live: LiveState): void;
  /**
   * Knowledge-base retrieval (chats with attached KBs): excerpts for `query` within `maxTokens`. They are
   * put in front of the latest user message of the request (never persisted) and counted as fixed tokens.
   */
  retrieve?(query: string, maxTokens: number, signal: AbortSignal): Promise<Retrieval | undefined>;
  /** llama.cpp slot for this chat (slot persistence); sent as `id_slot`. */
  idSlot?: number;
  /**
   * After the first request of a turn that asked the model not to think (the chat's Think setting is Off):
   * whether it thought anyway. The reply also gets a notice when it did.
   */
  onThinkOff?(ignored: boolean): void;
  /** The chat template rejected the requested effort and listed these instead (the turn is resent with thinking on). */
  onThinkLevels?(levels: string[]): void;
  /**
   * This request's thinking passed the model's reasoning budget: end it now ("Answer now"). At most once per
   * request; never for Gemini, which enforces the budget itself.
   */
  onReasoningBudget?(budget: number): void;
  /**
   * Asks the user whether the model may look at their existing files (Workspace file tools, chats outside a
   * project, see fileAccess.ts). Asked at most once per reply; the answer covers every gated call in it.
   * Without it those calls are denied.
   */
  requestFileAccess?(req: FileAccessRequest, signal: AbortSignal): Promise<FileAccessDecision>;
  /** The user chose "Allow for this chat": persist Conversation.params.fileAccess = "allow". */
  onFileAccessGranted?(): void;
  /** Tool-loop diagnostics (rounds, call decisions and timings, finalization); never tool results or keys. */
  onDiagnostic?(d: ToolLoopDiagnostic): void;
  /** Extra meta for the new assistant message (compare mode: its compare group). */
  meta?: MessageMeta;
  /** Tool rounds per turn (default MAX_TOOL_ROUNDS). */
  maxToolRounds?: number;
  /** Rounds with malformed tool calls the model may retry (default MAX_TOOL_REPAIRS). */
  maxToolRepairs?: number;
  /** Rounds in a row that learn nothing before the turn is finished (default MAX_STALLED_ROUNDS; 0 = never). */
  maxStalledRounds?: number;
  /** Run a round's calls one at a time in the model's order (default: concurrently). */
  serialToolCalls?: boolean;
  /**
   * The system prompt, used as is instead of buildSystemPrompt (custom instructions, the chat's prompt and
   * the tool guidance are not added).
   */
  systemPrompt?: string;
  /**
   * Keep long turns inside the context window by pruning this turn's tool output (oldest first) when the
   * request would not fit, and once more (the older half) when the provider rejects a request as too long,
   * which is then re-sent once. A turn that still does not fit ends with CONTEXT_FULL_MESSAGE as its reply.
   * Default: off (requests are sent as fitToContext leaves them; provider errors end the turn).
   */
  pruneToolResults?: boolean;
  /**
   * A tool round that comes back with nothing at all (no text, thinking or calls) is asked once more with a
   * "please continue" note after the tool results (Claude sometimes ends a turn empty right after tool
   * results), and a reply still empty names its stop reason when that isn't a normal end. Default: off.
   */
  retryEmptyReply?: boolean;
  signal: AbortSignal;
  now?: () => number;
  newId?: () => string;
}

type ToolCallPart = Extract<Part, { type: "tool_call" }>;

const schemaText = (tool: Tool) => JSON.stringify(tool.definition.parameters ?? { type: "object", properties: {} });

/**
 * Why a tool call can't run as sent (undefined = it can): written for the model, so it can retry with a
 * corrected call (bad JSON, unknown tool, arguments that don't match the schema).
 */
/** Notice on a reply whose model thought although the chat's Think setting is Off. */
export const THINK_OFF_IGNORED =
  "Thinking is set to Off, but this model thought anyway: it doesn't follow the setting (ZeeChat asked it not to think).";

export const reasoningBudgetNotice = (budget: number) =>
  `Thinking was stopped at this model's reasoning budget (about ${budget.toLocaleString()} tokens).`;

export function invalidToolCall(call: CompletedToolCall, tools: Tool[]): string | undefined {
  const tool = tools.find((t) => t.definition.name === call.name);
  if (!tool) {
    const names = tools.map((t) => t.definition.name);
    return (
      `Error: unknown tool "${call.name}". ` +
      (names.length ? `Available tools: ${names.join(", ")}. Call one of these by its exact name.` : "No tools are available; answer without them.")
    );
  }
  if (call.parseError) {
    return `Error: ${call.parseError}. Call ${call.name} again with a JSON object that matches this schema: ${schemaText(tool)}`;
  }
  const errors = validateArgs(tool.definition.parameters, call.args);
  if (errors.length) {
    return `Error: invalid arguments for ${call.name}:\n- ${errors.join("\n- ")}\nCall it again with arguments that match this schema: ${schemaText(tool)}`;
  }
  return undefined;
}

function stripUnsupported(messages: Message[], vision: boolean, notices: string[]): Message[] {
  if (vision) return messages;
  let dropped = 0;
  const out = messages.map((m) => {
    const parts = m.parts.filter((p) => {
      if (p.type === "image") {
        dropped++;
        return false;
      }
      return true;
    });
    return parts.length === m.parts.length ? m : { ...m, parts };
  });
  if (dropped) notices.push(`${dropped} image${dropped > 1 ? "s were" : " was"} not sent: this model does not support images.`);
  return out;
}

/** For models whose card says "no system prompt" (DeepSeek R1): prepend it to the first user turn. */
export function foldSystemIntoFirstUser(system: string, messages: Message[]): Message[] {
  const idx = messages.findIndex((m) => m.role === "user");
  if (idx === -1) return messages;
  const m = messages[idx];
  const out = messages.slice();
  out[idx] = { ...m, parts: [{ type: "text", text: system }, ...m.parts] };
  return out;
}

/** A continued message's meta without the previous run's outcome and per-request figures. */
function continuedMeta(meta: MessageMeta | undefined): MessageMeta {
  const {
    error: _e,
    finishReason: _f,
    tokensOut: _o,
    tokensEstimated: _te,
    tokensPerSecond: _t,
    durationMs: _d,
    notices: _n,
    contextDropped: _c,
    ...rest
  } = meta ?? {};
  return rest;
}

export async function runTurn(deps: RunnerDeps): Promise<Message> {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? nanoid;
  const started = now();

  const modelInfo = deps.cfg.models.find((m) => m.id === deps.conv.modelId);
  const supportsTools = modelInfo?.tools !== false;
  const supportsVision = modelInfo?.vision !== false;
  const tools = supportsTools ? deps.tools : [];
  const notices: string[] = [...(deps.notices ?? [])];

  // Full history (grows with tool rounds); each round sends a context-fitted view of it.
  const history: Message[] = stripUnsupported([...deps.messages], supportsVision, notices);
  const baseNotices = [...notices];

  const cont = deps.continueFrom;
  const parentId = deps.messages[deps.messages.length - 1]?.id;
  const assistant: Message = cont
    ? { ...cont, parts: cont.parts.map((p) => ({ ...p })), meta: { ...continuedMeta(cont.meta), model: deps.conv.modelId, provider: deps.cfg.name } }
    : {
        id: newId(),
        conversationId: deps.conv.id,
        role: "assistant",
        parts: [],
        createdAt: now(),
        ...(parentId ? { parentId } : {}),
        meta: { ...deps.meta, model: deps.conv.modelId, provider: deps.cfg.name },
      };
  if (notices.length) assistant.meta!.notices = [...notices];
  /** Stats of the earlier part of a continued message (merged into the final ones). */
  const prev = cont ? { tokensOut: cont.meta?.tokensOut, durationMs: cont.meta?.durationMs, estimated: cont.meta?.tokensEstimated } : undefined;

  // The prefill is the visible text only (reasoning is never sent back); trailing whitespace is trimmed
  // (Anthropic rejects it, and it tokenizes badly everywhere).
  let prefillPart: Extract<Part, { type: "text" }> | undefined;
  if (cont) {
    const last = assistant.parts[assistant.parts.length - 1];
    if (last?.type === "text") {
      last.text = last.text.trimEnd();
      // Trimming may have cut into the last token(s); new tokens only continue a run that still fits.
      finalizeTokens(last);
      prefillPart = last;
    }
  } else if (deps.prefill?.trim()) {
    prefillPart = { type: "text", text: deps.prefill.trimEnd() };
    assistant.parts.push(prefillPart);
  }
  const prefill = prefillPart?.text || undefined;
  const charsOf = () => assistant.parts.reduce((n, p) => n + (p.type === "text" || p.type === "reasoning" ? p.text.length : 0), 0);
  const charsAtStart = charsOf();
  deps.onAssistant(assistant);

  const setMeta = (patch: Partial<MessageMeta>) => {
    assistant.meta = { ...assistant.meta, ...patch };
  };
  const setContextNotices = (extra: string[]) => {
    const all = [...baseNotices, ...extra];
    setMeta({ notices: all.length ? all : undefined });
  };
  let firstTokenAt: number | undefined;
  let evalMs: number | undefined;
  /** Generation speed measured by the server (preferred over our own timing). */
  let providerTps: number | undefined;
  let live: LiveState = {};
  /** No token yet in the current round (prompt progress is only meaningful until then). */
  let awaitingToken = true;
  const setLive = (next: LiveState) => {
    live = next;
    deps.onLive?.(live);
  };
  const noteToken = () => {
    if (firstTokenAt === undefined) {
      firstTokenAt = now();
      setMeta({ firstTokenMs: firstTokenAt - started });
    }
    awaitingToken = false;
    if (live.progress) setLive({ ...live, progress: undefined });
  };
  /** "Show token confidence" (per chat), for providers that report logprobs. */
  const wantLogprobs = !!deps.conv.params?.logprobs && supportsLogprobs(deps.cfg);
  let storedTokens = countTokens(assistant.parts);
  const finish = async (patch: Partial<MessageMeta>): Promise<Message> => {
    const end = now();
    for (const p of assistant.parts) if (p.type === "text") finalizeTokens(p);
    setMeta({ ...patch, durationMs: end - started });
    // tokens per second over the generation phase (after the first token)
    let tokensOut = assistant.meta?.tokensOut;
    if (tokensOut === undefined) {
      const chars = charsOf() - charsAtStart;
      if (chars > 0) {
        tokensOut = Math.max(1, Math.round(chars / 4));
        setMeta({ tokensOut, tokensEstimated: true });
      }
    }
    const genMs = evalMs ?? (firstTokenAt !== undefined ? end - firstTokenAt : undefined);
    if (providerTps !== undefined) {
      setMeta({ tokensPerSecond: Math.round(providerTps * 10) / 10 });
    } else if (tokensOut !== undefined && genMs !== undefined && genMs > 0) {
      setMeta({ tokensPerSecond: Math.round((tokensOut / (genMs / 1000)) * 10) / 10 });
    }
    if (prev) {
      // Continued: totals cover the whole message; speed and timings describe the latest part.
      const m = assistant.meta!;
      setMeta({
        tokensOut: prev.tokensOut !== undefined || m.tokensOut !== undefined ? (prev.tokensOut ?? 0) + (m.tokensOut ?? 0) : undefined,
        durationMs: (prev.durationMs ?? 0) + (m.durationMs ?? 0),
        tokensEstimated: prev.estimated || m.tokensEstimated || undefined,
      });
    }
    deps.onAssistant(assistant);
    await deps.persist(assistant);
    return assistant;
  };

  // Cache-friendly prompt: byte-stable system prompt and tool definitions (sorted, stable key order).
  const baseSystem = deps.systemPrompt ?? buildSystemPrompt(deps.settings, deps.conv, tools.length > 0);
  const maxToolRounds = deps.maxToolRounds ?? MAX_TOOL_ROUNDS;
  const maxToolRepairs = deps.maxToolRepairs ?? MAX_TOOL_REPAIRS;
  const maxStalledRounds = deps.maxStalledRounds ?? MAX_STALLED_ROUNDS;
  const toolDefs = tools.length ? stableToolDefinitions(tools.map((t) => t.definition)) : undefined;
  const params = requestParams(deps.cfg, deps.conv.modelId, deps.settings, deps.conv);
  /** Cooler sampling for the rounds that answer a tool result (local providers; see toolRoundTemperature). */
  const toolTemperature = tools.length ? toolRoundTemperature(isLocalProvider(deps.cfg), deps.settings, deps.conv, params.temperature) : undefined;
  /** Rounds of this turn that had malformed tool calls (capped at MAX_TOOL_REPAIRS retries). */
  let repairRounds = 0;
  // Folding is a structural requirement of some model cards (DeepSeek R1), not a sampler preset.
  const foldSystem = !!findPreset(deps.conv.modelId)?.foldSystemPrompt;
  const limit = contextLimitFor(deps.cfg, deps.conv.modelId, deps.settings, deps.conv);
  const policy = overflowPolicyFor(deps.conv, deps.settings);
  let summary = deps.conv.params?.contextSummary;
  /** Set when summarising failed: later tool rounds of this turn truncate instead of retrying. */
  let summaryError: string | undefined;

  // Knowledge bases: retrieve once per turn for the latest user message (capped to a share of the budget).
  let retrieval: Retrieval | undefined;
  if (deps.retrieve) {
    const lastUser = [...history].reverse().find((m) => m.role === "user");
    const query = lastUser ? userQueryText(lastUser) : "";
    if (query) {
      const extra: string[] = [];
      try {
        retrieval = await deps.retrieve(query, retrievalCap(limit !== undefined ? contextBudget(limit, params.maxTokens) : undefined), deps.signal);
      } catch (e) {
        if (!deps.signal.aborted) extra.push(`Knowledge search failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (retrieval) {
        extra.push(...retrieval.notices);
        if (retrieval.sources.length) setMeta({ sources: retrieval.sources, retrievedTokens: retrieval.tokens });
      }
      if (extra.length) {
        baseNotices.push(...extra);
        setMeta({ notices: [...(assistant.meta?.notices ?? []), ...extra] });
        deps.onAssistant(assistant);
      }
    }
  }
  if (deps.signal.aborted) return finish({ finishReason: "aborted" });
  /** Tokens of the retrieved excerpts (always sent with the latest user message). */
  const retrievedTokens = retrieval?.block ? retrieval.tokens : 0;

  /** pruneToolResults: pruned copies of this turn's tool messages replace the originals for the rest of the turn. */
  const keepPruned = (pruned: Message[]) => {
    const byId = new Map(pruned.filter((m) => m.role === "tool").map((m) => [m.id, m]));
    for (let i = 0; i < history.length; i++) {
      const m = history[i].role === "tool" ? byId.get(history[i].id) : undefined;
      if (m) history[i] = m;
    }
  };
  /**
   * The turn no longer fits (pruneToolResults): it ends with CONTEXT_FULL_MESSAGE as the reply. When a
   * provider error led here, its message follows, so an error that only looked like an overflow is not lost.
   */
  const contextFull = (providerError?: string) => {
    setMeta({ error: undefined });
    // A new paragraph after earlier text (callers that join the text parts would otherwise run it on).
    const hasText = assistant.parts.some((p) => p.type === "text" && p.text.trim());
    const said = providerError?.trim() ? `\n\n(Provider said: ${providerError.trim().slice(0, 1000)})` : "";
    assistant.parts.push({ type: "text", text: (hasText ? `\n\n${CONTEXT_FULL_MESSAGE}` : CONTEXT_FULL_MESSAGE) + said });
    return finish({ finishReason: "context_overflow" });
  };

  /**
   * Fits the history into the context window per the overflow policy; a string = refuse to send,
   * `full` = it doesn't fit even with this turn's tool output pruned (pruneToolResults).
   */
  const prepare = async (firstRound: boolean): Promise<{ system?: string; messages: Message[] } | string | { full: true }> => {
    let system = baseSystem;
    let messages = history;
    const toolTokens = estimateToolTokens(toolDefs);
    if (limit !== undefined) {
      const budget = contextBudget(limit, params.maxTokens);
      const fixed =
        estimateSystemTokens(system) + toolTokens + retrievedTokens + (prefill && firstRound ? estimateSystemTokens(prefill) : 0);
      let count: TokenCounter | undefined;
      try {
        count = await deps.countTokens?.(history);
      } catch {
        count = undefined;
      }
      count ??= scaledCounter(calibrationRatio(history, deps.conv.modelId, fixed));
      let fit = fitToContext(history, { budget, fixed, count });
      /** The fixed tokens `fit` was computed with. */
      let fitFixed = fixed;
      if (policy === "stop" && fit.total > budget) {
        return (
          `This conversation no longer fits in the context window (about ${fit.total.toLocaleString()} tokens; ` +
          `${budget.toLocaleString()} available after reserving room for the reply). To continue, set "When the context is full" ` +
          "in Chat settings to leave out or summarize old messages, increase the context length, unpin messages, or start a new chat."
        );
      }
      const extra: string[] = [];
      let summarized = false;
      if (fit.dropped.length && policy === "summarize" && summaryError) extra.push(summaryError);
      else if (fit.dropped.length && policy === "summarize" && deps.summarize) {
        const allowance = summaryAllowance(budget);
        fitFixed = fixed + allowance;
        fit = fitToContext(history, { budget, fixed: fitFixed, count });
        const plan = planSummary(fit.dropped, summary);
        if (plan.kind === "reuse") {
          system = withSummary(system, plan.summary.text);
          summarized = true;
        } else if (plan.kind === "summarize") {
          setContextNotices(["Summarizing earlier messages to fit the context window…"]);
          deps.onAssistant(assistant);
          try {
            const text = await deps.summarize(plan.messages, plan.previous, deps.signal, allowance);
            summary = { text, throughId: fit.dropped[fit.dropped.length - 1].id, createdAt: now() };
            await deps.onSummary?.(summary);
            system = withSummary(system, text);
            summarized = true;
          } catch (e) {
            if (!deps.signal.aborted) {
              const msg = e instanceof Error ? e.message : String(e);
              summaryError = `Couldn't summarize the earlier messages (${msg}); they were left out instead.`;
              extra.push(summaryError);
            }
          }
        }
      }
      messages = fit.messages;
      if (deps.pruneToolResults && !fit.fits) {
        // fitToContext never drops the current turn: its tool output is what has to give.
        const pruned = pruneTurnToolResults(messages, { budget, fixed: fitFixed, count });
        if (!pruned.fits) return { full: true };
        if (pruned.pruned) keepPruned(pruned.messages);
        messages = pruned.messages;
      }
      const dropped = countDroppedTurns(fit.dropped);
      if (dropped) extra.unshift(droppedNotice(dropped, summarized));
      setMeta({ contextDropped: dropped || undefined });
      setContextNotices(extra);
    }
    if (retrieval?.block) messages = withRetrievedContext(messages, retrieval.block);
    // What the server will count as tokensIn for this request, in our estimate (calibrates later turns).
    setMeta({ promptEstimate: estimateSystemTokens(system) + toolTokens + messages.reduce((n, m) => n + estimateMessageTokens(m), 0) });
    if (system && foldSystem) {
      messages = foldSystemIntoFirstUser(system, messages);
      system = undefined;
    }
    return { system, messages };
  };

  /** Last message of this turn's chain (tool messages hang below the assistant, one after another). */
  let tail = assistant.id;
  /** Lookups already made in this turn: repeats are answered from them instead of running again. */
  const guard = createRepeatGuard();
  /** Call ids used in this turn: a reused id would pair a result with the wrong call. */
  const usedIds = new Set<string>();
  /** A round in which every call repeated an earlier lookup was answered with a warning. */
  let warnedRepeat = false;
  /** Rounds in a row in which every call came back empty, failed or was skipped. */
  let stalled = 0;
  /** Whether Workspace file reads still need the user's OK in this reply, and the files this chat made. */
  let fileGate = fileAccessGateOn(deps.conv, deps.settings);
  const ownFiles = ownFilePaths(deps.messages);
  /** The user's answer for this reply (asked by the first gated call; later ones reuse it). */
  let fileDecision: Promise<FileAccessDecision> | undefined;
  const askFileAccess = async (req: FileAccessRequest, part: ToolCallPart): Promise<FileAccessDecision | "aborted"> => {
    part.status = "waiting";
    deps.onAssistant(assistant);
    fileDecision ??= (deps.requestFileAccess ? deps.requestFileAccess(req, deps.signal) : Promise.resolve<FileAccessDecision>("deny")).then(
      (d) => {
        if (d === "chat") {
          fileGate = false;
          deps.onFileAccessGranted?.();
        }
        return d;
      },
      (): FileAccessDecision => "deny",
    );
    const d = await untilAborted(fileDecision, deps.signal);
    if (d !== "aborted") {
      part.status = "running";
      deps.onAssistant(assistant);
    }
    return d;
  };
  const diag = (d: Omit<ToolLoopDiagnostic, "turnId" | "model">) => deps.onDiagnostic?.({ turnId: assistant.id, model: deps.conv.modelId, ...d });

  type Streamed =
    | { end: Message }
    | { calls: CompletedToolCall[]; text: string; textPart?: Extract<Part, { type: "text" }>; finishReason: string; ignoredCalls: number };

  /**
   * One inference request: streams its text/reasoning into the assistant message and collects its tool
   * calls. `finalizing`: the turn's last request, made with tools disabled (any tool call is ignored).
   * `overflowRetried`: this is the pruned re-send of a request the provider rejected as too long.
   * `nudged`: this is the re-ask of an empty tool round, with CONTINUE_NOTE after the tool results (retryEmptyReply).
   */
  const streamRound = async (round: number, finalizing: boolean, overflowRetried = false, nudged = false): Promise<Streamed> => {
    const failed = (msg: string) => (finalizing ? `Couldn't write a final answer after the tool rounds: ${msg}` : msg);
    const prepared = await prepare(round === 1);
    if (deps.signal.aborted) return { end: await finish({ finishReason: "aborted" }) };
    if (typeof prepared === "string") return { end: await finish({ error: prepared, finishReason: "context_overflow" }) };
    if ("full" in prepared) return { end: await contextFull() };

    // `reasoning` is only set for models that may think (see effectiveThink): Ollama 400s otherwise, and an
    // explicit false matters because thinking models (qwen3, deepseek-r1…) think when the flag is omitted.
    const req: ChatRequest = { ...params, model: deps.conv.modelId, stream: true, messages: prepared.messages };
    // A prefilled reply is answer text: thinking can't come first any more. llama.cpp doesn't say whether a
    // model thinks, and rejects a prefill while the template's enable_thinking is on: always ask it explicitly.
    const llamaCpp = isLlamaServerProvider(deps.cfg);
    // The final, tools-disabled request doesn't think either: a thinking model reasons its way back to "let's
    // search for…" (seen with Mellum on llama.cpp) instead of writing the answer from what it collected.
    if ((req.reasoning !== undefined || llamaCpp) && (deps.noThink || prefill || finalizing)) req.reasoning = false;
    // Later tool rounds resend this message (prefix included) as history instead.
    if (round === 1 && prefill) req.prefill = prefill;
    if (wantLogprobs) req.logprobs = true;
    if (prepared.system) req.system = prepared.system;
    // The re-ask of an empty tool round: a note after the tool results (only in this request, never kept).
    if (nudged) req.messages = [...req.messages, { id: newId(), conversationId: deps.conv.id, role: "user", createdAt: now(), parts: [{ type: "text", text: CONTINUE_NOTE }] }];
    if (toolDefs) req.tools = toolDefs;
    if (round > 1 && toolTemperature !== undefined) req.temperature = toolTemperature;
    if (deps.idSlot !== undefined) req.idSlot = deps.idSlot;
    if (finalizing && isLocalProvider(deps.cfg)) {
      // Local servers: plain chat without tools (see collapseToolRounds); the system prompt loses its tool guidance.
      delete req.tools;
      req.messages = collapseToolRounds(req.messages, FINALIZE_INSTRUCTION);
      if (req.system) {
        const system = req.system.replace(TOOL_GUIDANCE, "").replace(/\n{3,}/g, "\n\n").trim();
        if (system) req.system = system;
        else delete req.system;
      }
    } else if (finalizing) {
      // Hosted APIs enforce tool_choice: the definitions stay (same prompt prefix, valid history).
      req.toolChoice = "none";
      req.messages = [
        ...req.messages,
        { id: "finalize", conversationId: deps.conv.id, role: "user", createdAt: now(), parts: [{ type: "text", text: FINALIZE_INSTRUCTION }] },
      ];
    }
    const problems = toolPairProblems(req.messages);
    diag({ round, event: "request", toolsDisabled: finalizing || undefined, shape: historyShape(req.messages), ...(problems.length ? { problems } : {}) });

    const acc = createToolCallAccumulator();
    let sawToolCall = false;
    let ignoredCalls = 0;
    let finishReason = "stop";
    let reasoningStart: number | undefined;
    let errored = false;
    let errorMessage = "";

    // Text/reasoning parts for this round are appended after any earlier tool_call parts.
    let textPart: Extract<Part, { type: "text" }> | undefined = round === 1 ? prefillPart : undefined;
    let reasoningPart: Extract<Part, { type: "reasoning" }> | undefined;
    // Gemini gets the budget as thinkingBudget; elsewhere thinking is ended once it passes it (estimated tokens).
    const asked =
      deps.onReasoningBudget &&
      deps.cfg.kind !== "gemini" &&
      req.reasoning !== false &&
      reasoningBudgetSupported(deps.cfg.kind, deps.cfg.flavor, modelInfo, deps.conv.modelId)
        ? req.reasoningBudget
        : undefined;
    const budget = asked !== undefined && asked >= 0 ? asked : undefined;
    let budgetHit = false;
    /**
     * The template rejected the requested effort before any output ("Supported types are xhigh, medium, and
     * low"): remember its levels and resend once with thinking on, which uses the template's default effort.
     */
    const effortRejected = (msg: string) => {
      if (typeof req.reasoning !== "string" || reasoningPart || (textPart && textPart !== prefillPart) || sawToolCall) return false;
      const levels = rejectedEffortLevels(msg);
      if (!levels) return false;
      params.reasoning = true;
      deps.onThinkLevels?.(levels);
      return true;
    };
    /**
     * pruneToolResults: the provider rejected the prompt as too long before any output. The older half of
     * this turn's remaining tool output is pruned and this request re-sent, once; a second overflow (or
     * nothing left to prune) ends the turn with CONTEXT_FULL_MESSAGE. Undefined = not handled here.
     */
    const overflowed = async (msg: string): Promise<Streamed | undefined> => {
      if (!deps.pruneToolResults || !CONTEXT_OVERFLOW_RE.test(msg)) return undefined;
      if (reasoningPart || (textPart && textPart !== prefillPart) || sawToolCall) return undefined;
      setMeta({ error: undefined });
      const pruned = overflowRetried ? undefined : pruneOlderTurnToolResults(history);
      if (!pruned?.pruned) return { end: await contextFull(msg) };
      keepPruned(pruned.messages);
      return streamRound(round, finalizing, true, nudged);
    };
    awaitingToken = true;
    if (live.progress || live.completionId) setLive({});

    try {
      for await (const ev of deps.adapter.chat(deps.cfg, deps.apiKey, req, deps.signal)) {
        if (deps.signal.aborted) break;
        switch (ev.type) {
          case "text":
            noteToken();
            if (!textPart) {
              textPart = { type: "text", text: "" };
              assistant.parts.push(textPart);
            }
            textPart.text += ev.delta;
            if (ev.signature) textPart.signature = ev.signature;
            break;
          case "reasoning":
            noteToken();
            if (!reasoningPart) {
              reasoningStart = now();
              reasoningPart = { type: "reasoning", text: "" };
              assistant.parts.push(reasoningPart);
            }
            reasoningPart.text += ev.delta;
            reasoningPart.durationMs = now() - (reasoningStart ?? now());
            if (budget !== undefined && !budgetHit && estimateTokens(reasoningPart.text) >= budget) {
              budgetHit = true;
              const notice = reasoningBudgetNotice(budget);
              if (!baseNotices.includes(notice)) {
                baseNotices.push(notice);
                setMeta({ notices: [...(assistant.meta?.notices ?? []), notice] });
              }
              deps.onReasoningBudget?.(budget);
            }
            break;
          case "tool_call":
            // Never run during finalization, whatever the model sends (counted for diagnostics).
            if (finalizing) {
              if (ev.name) ignoredCalls++;
              break;
            }
            sawToolCall = true;
            acc.push(ev);
            break;
          case "tokens":
            // Only for answer text (the adapters drop reasoning tokens); never for a reasoning part.
            if (textPart) storedTokens += appendTokens(textPart, ev.tokens, storedTokens);
            break;
          case "notice":
            if (!baseNotices.includes(ev.message)) {
              baseNotices.push(ev.message);
              setMeta({ notices: [...(assistant.meta?.notices ?? []), ev.message] });
            }
            break;
          case "retro_reasoning":
            // The template opened <think> in the prompt: this round's text so far was reasoning.
            if (textPart && textPart !== prefillPart) {
              const idx = assistant.parts.indexOf(textPart);
              if (reasoningPart) {
                reasoningPart.text += textPart.text;
                if (idx !== -1) assistant.parts.splice(idx, 1);
              } else {
                reasoningStart = firstTokenAt ?? started;
                reasoningPart = { type: "reasoning", text: textPart.text, durationMs: now() - reasoningStart };
                if (idx !== -1) assistant.parts[idx] = reasoningPart;
              }
              textPart = undefined;
            }
            break;
          case "progress":
            if (awaitingToken) {
              setLive({ ...live, progress: { processed: ev.processed, total: ev.total, ...(ev.cached ? { cached: ev.cached } : {}) } });
            }
            break;
          case "response_id":
            setLive({ ...live, completionId: ev.id });
            break;
          case "usage": {
            const patch: Partial<MessageMeta> = {};
            for (const k of ["tokensIn", "tokensOut", "promptMs", "promptTokensPerSecond", "cachedTokens", "loadMs"] as const) {
              if (ev[k] !== undefined) patch[k] = ev[k];
            }
            setMeta(patch);
            if (ev.evalMs !== undefined && ev.evalMs > 0) evalMs = ev.evalMs;
            if (ev.tokensPerSecond !== undefined && ev.tokensPerSecond > 0) providerTps = ev.tokensPerSecond;
            break;
          }
          case "done":
            finishReason = ev.finishReason;
            break;
          case "error":
            errored = true;
            errorMessage = ev.message;
            // pruneToolResults: an overflow may be retried, so its error is only shown if it is not (below).
            if (!deps.pruneToolResults || !CONTEXT_OVERFLOW_RE.test(ev.message)) setMeta({ error: failed(ev.message) });
            break;
        }
        deps.onAssistant(assistant);
        if (errored) break;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (deps.signal.aborted) return { end: await finish({ finishReason: "aborted" }) };
      if (effortRejected(msg)) return streamRound(round, finalizing, overflowRetried, nudged);
      const overflow = await overflowed(msg);
      if (overflow) return overflow;
      return { end: await finish({ error: failed(msg), finishReason: "error" }) };
    }

    if (deps.signal.aborted) return { end: await finish({ finishReason: "aborted" }) };
    if (errored && effortRejected(errorMessage)) {
      setMeta({ error: undefined });
      return streamRound(round, finalizing, overflowRetried, nudged);
    }
    if (errored) {
      const overflow = await overflowed(errorMessage);
      if (overflow) return overflow;
      if (!assistant.meta?.error) setMeta({ error: failed(errorMessage) });
      return { end: await finish({ finishReason: "error" }) };
    }
    // Whitespace-only text (e.g. the "\n\n" a template leaves after a closed think block) is not part of the
    // reply: kept, it adds blank lines between tool rounds and at the top of a copied reply.
    if (textPart && textPart !== prefillPart && !textPart.text.trim()) {
      assistant.parts.splice(assistant.parts.indexOf(textPart), 1);
      textPart = undefined;
      deps.onAssistant(assistant);
    }
    // Think set to Off: did the model follow it? Checked once, on the turn's first complete request.
    if (round === 1 && params.reasoning === false && req.reasoning === false) {
      const ignored = !!reasoningPart;
      if (ignored && !baseNotices.includes(THINK_OFF_IGNORED)) {
        baseNotices.push(THINK_OFF_IGNORED);
        setMeta({ notices: [...(assistant.meta?.notices ?? []), THINK_OFF_IGNORED] });
        deps.onAssistant(assistant);
      }
      deps.onThinkOff?.(ignored);
    }
    // Nothing at all (no text, reasoning or calls) would leave a blank reply. Finalization explains its own.
    if (!finalizing && !sawToolCall && !textPart && !reasoningPart) {
      // Out of output tokens (hidden thinking can use them all): asking again would hit the same cap.
      const outOfTokens = finishReason === "max_tokens" || finishReason === "length";
      if (deps.retryEmptyReply && outOfTokens) return { end: await finish({ error: OUT_OF_TOKENS_MESSAGE, finishReason: "error" }) };
      if (deps.retryEmptyReply && round > 1 && !nudged) return streamRound(round, finalizing, overflowRetried, true);
      const why = deps.retryEmptyReply && finishReason !== "end_turn" && finishReason !== "stop" ? ` (stop reason: ${finishReason})` : "";
      return { end: await finish({ error: why ? `${EMPTY_REPLY_MESSAGE.replace(/.$/, "")}${why}.` : EMPTY_REPLY_MESSAGE, finishReason: "error" }) };
    }
    return { calls: sawToolCall ? acc.finish() : [], text: textPart?.text ?? "", textPart, finishReason, ignoredCalls };
  };

  /** Runs one round's calls (repeated lookups are answered from earlier results, never run again). */
  const runCalls = async (round: number, calls: CompletedToolCall[], callParts: ToolCallPart[]) => {
    const firstInBatch = new Map<string, number>();
    // Which calls need the user's OK, decided for the whole batch first so one question names all of them.
    const needs = calls.map((c) => (fileGate && tools.find((t) => t.definition.name === c.name)?.workspaceFiles ? fileAccessNeed(c.name, c.args, ownFiles) : undefined));
    const gated = calls.flatMap((c, i) => (needs[i] ? [c] : []));
    const fileRequest: FileAccessRequest | undefined = gated.length
      ? { callId: gated[0].id, tools: [...new Set(gated.map((c) => c.name))], paths: [...new Set(needs.flatMap((n) => n ?? []))] }
      : undefined;
    const pending: Array<Promise<CallOutcome>> = [];
    /** serialToolCalls: the previous call's run; each run starts after it (the checks below are unchanged). */
    let chain: Promise<unknown> | undefined = deps.serialToolCalls ? Promise.resolve() : undefined;
    calls.forEach((c, i) => {
      pending[i] = (async (): Promise<CallOutcome> => {
        const problem = invalidToolCall(c, tools);
        if (problem) return { content: problem, isError: true, decision: "invalid" };
        // Everything up to the first await runs synchronously, so every check sees only earlier rounds.
        const key = callKey(c.name, c.args);
        const same = READ_ONLY_LOOKUPS.has(c.name) ? firstInBatch.get(key) : undefined;
        if (same !== undefined) {
          const first = await pending[same];
          return { content: repeatNotice(c.name, first.content), isError: first.isError, skipped: true, decision: "duplicate_in_batch" };
        }
        firstInBatch.set(key, i);
        const d = guard.check(c.name, c.args);
        if (d.kind === "repeat") return { content: repeatNotice(c.name, d.content), isError: d.isError, skipped: true, decision: "repeat" };
        if (d.kind === "similar") return { content: similarNotice(d.earlier), isError: false, skipped: true, decision: "similar" };
        if (d.kind === "unavailable") return { content: unavailableNotice(c.name, d.content), isError: true, skipped: true, decision: "unavailable" };
        const tool = tools.find((t) => t.definition.name === c.name);
        const need = fileGate ? needs[i] : undefined;
        if (need && fileRequest) {
          const answer = await askFileAccess(fileRequest, callParts[i]);
          if (answer === "aborted") return { content: "Error: cancelled", isError: true, decision: "aborted" };
          if (answer === "deny") return { content: FILE_ACCESS_DENIED, isError: true, decision: "denied_by_user" };
        }
        const execute = async (): Promise<CallOutcome> => {
          const t0 = now();
          const r = await executeTool(tool, c.name, c.args, {
            settings: deps.settings,
            signal: deps.signal,
            callId: c.id,
            conversation: { id: deps.conv.id, projectId: deps.conv.projectId },
          });
          guard.record(c.name, c.args, r);
          // A file this reply created or edited is the chat's own: reading it back needs no OK.
          const made = tool?.workspaceFiles && !r.isError ? parseFileToolResult(r.content) : undefined;
          if (made) ownFiles.add(made.relPath);
          return { ...r, decision: need ? "allowed_by_user" : d.retry ? "retry" : "run", ms: now() - t0 };
        };
        if (!chain) return execute();
        // Stopped while queued: the tool never starts (a failed call, as executeTool reports a cancelled one).
        const run = chain.then((): Promise<CallOutcome> | CallOutcome =>
          deps.signal.aborted ? { content: "Error: cancelled", isError: true, decision: "aborted" } : execute(),
        );
        chain = run.catch(() => undefined);
        return run;
      })();
    });
    const results = await Promise.all(pending);
    results.forEach((r, i) => {
      const status = r.skipped ? "skipped" : r.isError ? "error" : isEmptyResult(r.content) ? "empty" : "ok";
      diag({
        round,
        event: "tool",
        tool: calls[i].name,
        callId: calls[i].id,
        decision: r.decision,
        status,
        resultChars: r.content.length,
        ...(r.ms !== undefined ? { ms: r.ms } : {}),
        ...(/\[truncated\]\s*$/.test(r.content) ? { truncated: true } : {}),
      });
      callParts[i].status = r.skipped ? "skipped" : r.isError ? "error" : "done";
      callParts[i].result = r.content;
    });
    return results;
  };

  /**
   * The tool budget is spent or the model keeps repeating itself: one more request with tools disabled, so
   * the reply ends with an answer from what was collected (or an honest partial status), never a bare error.
   */
  const finalize = async (reason: FinalizeReason, round: number): Promise<Message> => {
    diag({ round, event: "finalize", reason });
    const notice = finalizeNotice(reason);
    baseNotices.push(notice);
    setMeta({ notices: [...(assistant.meta?.notices ?? []), notice] });
    deps.onAssistant(assistant);
    const r = await streamRound(round, true);
    if ("end" in r) {
      diag({ round, event: "finalize_result", reason, outcome: r.end.meta?.finishReason === "aborted" ? "aborted" : "error" });
      return r.end;
    }
    // A tool call written out as text is not an answer (and not worth keeping in the reply).
    const callText = isToolCallText(r.text);
    if (callText && r.textPart) assistant.parts.splice(assistant.parts.indexOf(r.textPart), 1);
    const answered = !!r.text.trim() && !callText;
    const ignoredCalls = r.ignoredCalls + (callText ? 1 : 0);
    diag({ round, event: "finalize_result", reason, outcome: answered ? "answer" : "no_answer", ...(ignoredCalls ? { ignoredCalls } : {}) });
    if (answered) return finish({ finishReason: r.finishReason });
    return finish({
      error:
        (reason === "budget"
          ? `Tool loop limit reached (${maxToolRounds} rounds) and the model didn't write an answer from what it found.`
          : reason === "stalled"
            ? "The last lookups found nothing and the model didn't write an answer from what it found."
            : "The model kept repeating the same lookups and didn't write an answer from what it found.") +
        " The lookups it completed are shown above.",
      finishReason: "tool_loop_limit",
    });
  };

  for (let round = 1; round <= maxToolRounds; round++) {
    /** This round's parts start here (the history snapshot holds only this round's text and calls). */
    const roundStart = round === 1 ? 0 : assistant.parts.length;
    const r = await streamRound(round, false);
    if ("end" in r) return r.end;
    if (!r.calls.length) return finish({ finishReason: r.finishReason });

    // ---- execute tool calls ------------------------------------------------
    const calls = r.calls.map((c) => {
      const call = usedIds.has(c.id) ? { ...c, id: newCallId() } : c;
      usedIds.add(call.id);
      return call;
    });
    const callParts: ToolCallPart[] = calls.map((c) => ({
      type: "tool_call",
      id: c.id,
      name: c.name,
      args: c.args,
      status: "running",
      ...(c.signature ? { signature: c.signature } : {}),
    }));
    assistant.parts.push(...callParts);
    deps.onAssistant(assistant);

    const results = await runCalls(round, calls, callParts);
    deps.onAssistant(assistant);

    // This round as a history message for the next one: earlier rounds' calls are already in the history
    // with their results, and repeating them here would leave them unanswered after this message.
    const assistantSnapshot: Message = { ...assistant, parts: assistant.parts.slice(roundStart) };
    const toolMessage: Message = {
      id: newId(),
      conversationId: deps.conv.id,
      role: "tool",
      createdAt: now(),
      parentId: tail,
      parts: results.map((res, i) => ({
        type: "tool_result",
        toolCallId: callParts[i].id,
        name: callParts[i].name,
        content: res.content,
        isError: res.isError,
      })),
    };
    deps.onToolMessage(toolMessage);
    await deps.persist(toolMessage);
    history.push(assistantSnapshot, toolMessage);
    tail = toolMessage.id;

    if (deps.signal.aborted) return finish({ finishReason: "aborted" });
    const invalid = results.filter((res) => res.decision === "invalid").map((res) => res.content);
    if (invalid.length && ++repairRounds > maxToolRepairs) {
      // The problem without the schema (that part is for the model).
      const detail = invalid[0]
        .replace(/^Error: /, "")
        .split(/\.?\s*Call (?:it|\S+) again/)[0]
        .replace(/:\n- /, ": ")
        .replace(/\n- /g, "; ");
      return finish({
        error: `The model kept making invalid tool calls (${repairRounds} attempts), so ZeeChat stopped. Last problem: ${detail}`,
        finishReason: "tool_error",
      });
    }

    // No progress: every (valid) call repeated an earlier lookup. Warned once, then the turn is finished.
    const valid = results.filter((res) => res.decision !== "invalid");
    if (valid.length && valid.every((res) => res.skipped)) {
      if (warnedRepeat) return finalize("repetition", round + 1);
      warnedRepeat = true;
    }
    // Nothing learned for several rounds in a row (searches finding nothing, failures, skipped repeats).
    stalled = valid.length && valid.every((res) => res.skipped || res.isError || isEmptyResult(res.content)) ? stalled + 1 : 0;
    if (maxStalledRounds > 0 && stalled >= maxStalledRounds) return finalize("stalled", round + 1);
  }

  return finalize("budget", maxToolRounds + 1);
}

/** `p`, or "aborted" as soon as `signal` fires (a question the user never answers can't hang the turn). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | "aborted"> {
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    const onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    p.then((v) => {
      signal.removeEventListener("abort", onAbort);
      resolve(v);
    });
  });
}

interface CallOutcome {
  content: string;
  isError: boolean;
  /** Not run: answered from an earlier lookup (or a notice that it repeats one). */
  skipped?: true;
  /** `aborted`: queued behind a serial call and not started because the turn was stopped. */
  decision: "run" | "retry" | "repeat" | "similar" | "unavailable" | "duplicate_in_batch" | "invalid" | "aborted" | "allowed_by_user" | "denied_by_user";
  ms?: number;
}
