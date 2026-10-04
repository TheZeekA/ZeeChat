// The agent loop for one user turn: stream the assistant reply, execute tool calls,
// feed results back, repeat (bounded), and keep the store informed on every update.

import { nanoid } from "nanoid";
import {
  calibrationRatio,
  contextBudget,
  countDroppedTurns,
  droppedNotice,
  estimateMessageTokens,
  estimateSystemTokens,
  estimateToolTokens,
  fitToContext,
  overflowPolicyFor,
  planSummary,
  scaledCounter,
  summaryAllowance,
  withSummary,
  type TokenCounter,
} from "./context";
import { appendTokens, countTokens, finalizeTokens, supportsLogprobs } from "./logprobs";
import { contextLimitFor, requestParams, toolRoundTemperature } from "./params";
import { findPreset } from "./presets";
import { isLlamaServerProvider } from "./flavor";
import { isLocalProvider } from "./providers";
import { buildSystemPrompt, stableToolDefinitions } from "./prompt";
import { retrievalCap, userQueryText, withRetrievedContext, type Retrieval } from "./rag";
import { createToolCallAccumulator, type CompletedToolCall } from "./toolArgs";
import { executeTool, type Tool } from "./tools/registry";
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

export const MAX_TOOL_ROUNDS = 8;
/** Rounds with malformed tool calls (bad JSON, unknown tool, invalid arguments) the model may retry per turn. */
export const MAX_TOOL_REPAIRS = 2;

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
  /** Extra meta for the new assistant message (compare mode: its compare group). */
  meta?: MessageMeta;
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
  const notices: string[] = [];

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
  const baseSystem = buildSystemPrompt(deps.settings, deps.conv, tools.length > 0);
  const toolDefs = tools.length ? stableToolDefinitions(tools.map((t) => t.definition)) : undefined;
  const params = requestParams(deps.cfg, deps.conv.modelId, deps.settings, deps.conv);
  /** Cooler sampling for the rounds that answer a tool result (local providers; see toolRoundTemperature). */
  const toolTemperature = tools.length ? toolRoundTemperature(isLocalProvider(deps.cfg), deps.settings, deps.conv, params.temperature) : undefined;
  /** Rounds of this turn that had malformed tool calls (capped at MAX_TOOL_REPAIRS retries). */
  let repairRounds = 0;
  const foldSystem = deps.settings.generation.usePresets && !!findPreset(deps.conv.modelId)?.foldSystemPrompt;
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

  /** Fits the history into the context window per the overflow policy; a string = refuse to send. */
  const prepare = async (firstRound: boolean): Promise<{ system?: string; messages: Message[] } | string> => {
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
        fit = fitToContext(history, { budget, fixed: fixed + allowance, count });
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

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    const prepared = await prepare(round === 1);
    if (deps.signal.aborted) return finish({ finishReason: "aborted" });
    if (typeof prepared === "string") return finish({ error: prepared, finishReason: "context_overflow" });

    // `reasoning` is only set for models that may think (see effectiveThink): Ollama 400s otherwise, and an
    // explicit false matters because thinking models (qwen3, deepseek-r1…) think when the flag is omitted.
    const req: ChatRequest = { ...params, model: deps.conv.modelId, stream: true, messages: prepared.messages };
    // A prefilled reply is answer text: thinking can't come first any more. llama.cpp doesn't say whether a
    // model thinks, and rejects a prefill while the template's enable_thinking is on: always ask it explicitly.
    const llamaCpp = isLlamaServerProvider(deps.cfg);
    if ((req.reasoning !== undefined || llamaCpp) && (deps.noThink || prefill)) req.reasoning = false;
    // Later tool rounds resend this message (prefix included) as history instead.
    if (round === 1 && prefill) req.prefill = prefill;
    if (wantLogprobs) req.logprobs = true;
    if (prepared.system) req.system = prepared.system;
    if (toolDefs) req.tools = toolDefs;
    if (round > 1 && toolTemperature !== undefined) req.temperature = toolTemperature;
    if (deps.idSlot !== undefined) req.idSlot = deps.idSlot;

    const acc = createToolCallAccumulator();
    let sawToolCall = false;
    let finishReason = "stop";
    let reasoningStart: number | undefined;
    let errored = false;

    // Text/reasoning parts for this round are appended after any earlier tool_call parts.
    let textPart: Extract<Part, { type: "text" }> | undefined = round === 1 ? prefillPart : undefined;
    let reasoningPart: Extract<Part, { type: "reasoning" }> | undefined;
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
            break;
          case "tool_call":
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
            setMeta({ error: ev.message });
            break;
        }
        deps.onAssistant(assistant);
        if (errored) break;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (deps.signal.aborted) return finish({ finishReason: "aborted" });
      return finish({ error: msg, finishReason: "error" });
    }

    if (deps.signal.aborted) return finish({ finishReason: "aborted" });
    if (errored) return finish({ finishReason: "error" });

    if (!sawToolCall) return finish({ finishReason });

    // ---- execute tool calls ------------------------------------------------
    const calls = acc.finish();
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

    const invalid: string[] = [];
    const results = await Promise.all(
      calls.map(async (c, i) => {
        const problem = invalidToolCall(c, tools);
        if (problem) {
          invalid.push(problem);
          return { content: problem, isError: true, part: callParts[i] };
        }
        const tool = tools.find((t) => t.definition.name === c.name);
        const r = await executeTool(tool, c.name, c.args, { settings: deps.settings });
        return { ...r, part: callParts[i] };
      }),
    );

    for (const r of results) {
      r.part.status = r.isError ? "error" : "done";
      r.part.result = r.content;
    }
    deps.onAssistant(assistant);

    // Snapshot the assistant so far as a history message for the next round.
    const assistantSnapshot: Message = { ...assistant, parts: [...assistant.parts] };
    const toolMessage: Message = {
      id: newId(),
      conversationId: deps.conv.id,
      role: "tool",
      createdAt: now(),
      parentId: tail,
      parts: results.map((r) => ({
        type: "tool_result",
        toolCallId: r.part.id,
        name: r.part.name,
        content: r.content,
        isError: r.isError,
      })),
    };
    deps.onToolMessage(toolMessage);
    await deps.persist(toolMessage);
    history.push(assistantSnapshot, toolMessage);
    tail = toolMessage.id;

    if (deps.signal.aborted) return finish({ finishReason: "aborted" });
    if (invalid.length && ++repairRounds > MAX_TOOL_REPAIRS) {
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
  }

  return finish({
    error: `Tool loop limit reached (${MAX_TOOL_ROUNDS} rounds). The model kept calling tools without answering.`,
    finishReason: "tool_loop_limit",
  });
}
