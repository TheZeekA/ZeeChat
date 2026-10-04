// The agent loop for one user turn: stream the assistant reply, execute tool calls,
// feed results back, repeat (bounded), and keep the store informed on every update.

import { nanoid } from "nanoid";
import { requestParams } from "./params";
import { findPreset } from "./presets";
import { buildSystemPrompt } from "./prompt";
import { createToolCallAccumulator } from "./toolArgs";
import { executeTool, type Tool } from "./tools/registry";
import type {
  ChatRequest,
  Conversation,
  Message,
  MessageMeta,
  Part,
  ProviderAdapter,
  ProviderConfig,
  Settings,
} from "./types";

export const MAX_TOOL_ROUNDS = 8;

export interface RunnerDeps {
  adapter: ProviderAdapter;
  cfg: ProviderConfig;
  apiKey?: string;
  settings: Settings;
  conv: Conversation;
  /** Full history up to and including the latest user message. */
  messages: Message[];
  tools: Tool[];
  /** Called with the (mutating) assistant message on creation and after every event. */
  onAssistant(m: Message): void;
  /** Called once per completed tool call with the persisted tool-result message. */
  onToolMessage(m: Message): void;
  persist(m: Message): Promise<void>;
  signal: AbortSignal;
  now?: () => number;
  newId?: () => string;
}

type ToolCallPart = Extract<Part, { type: "tool_call" }>;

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

export async function runTurn(deps: RunnerDeps): Promise<Message> {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? nanoid;
  const started = now();

  const modelInfo = deps.cfg.models.find((m) => m.id === deps.conv.modelId);
  const supportsTools = modelInfo?.tools !== false;
  const supportsVision = modelInfo?.vision !== false;
  const tools = supportsTools ? deps.tools : [];
  const notices: string[] = [];

  let history: Message[] = stripUnsupported([...deps.messages], supportsVision, notices);

  const assistant: Message = {
    id: newId(),
    conversationId: deps.conv.id,
    role: "assistant",
    parts: [],
    createdAt: now(),
    meta: { model: deps.conv.modelId, provider: deps.cfg.name },
  };
  if (notices.length) assistant.meta!.notices = [...notices];
  deps.onAssistant(assistant);

  const setMeta = (patch: Partial<MessageMeta>) => {
    assistant.meta = { ...assistant.meta, ...patch };
  };
  let firstTokenAt: number | undefined;
  let evalMs: number | undefined;
  const noteToken = () => {
    if (firstTokenAt === undefined) {
      firstTokenAt = now();
      setMeta({ firstTokenMs: firstTokenAt - started });
    }
  };
  const finish = async (patch: Partial<MessageMeta>): Promise<Message> => {
    const end = now();
    setMeta({ ...patch, durationMs: end - started });
    // tokens per second over the generation phase (after the first token)
    let tokensOut = assistant.meta?.tokensOut;
    if (tokensOut === undefined) {
      const chars = assistant.parts.reduce((n, p) => n + (p.type === "text" || p.type === "reasoning" ? p.text.length : 0), 0);
      if (chars > 0) {
        tokensOut = Math.max(1, Math.round(chars / 4));
        setMeta({ tokensOut, tokensEstimated: true });
      }
    }
    const genMs = evalMs ?? (firstTokenAt !== undefined ? end - firstTokenAt : undefined);
    if (tokensOut !== undefined && genMs !== undefined && genMs > 0) {
      setMeta({ tokensPerSecond: Math.round((tokensOut / (genMs / 1000)) * 10) / 10 });
    }
    deps.onAssistant(assistant);
    await deps.persist(assistant);
    return assistant;
  };

  let system = buildSystemPrompt(deps.settings, deps.conv, tools.length > 0);
  const params = requestParams(deps.cfg, deps.conv.modelId, deps.settings, deps.conv);
  if (system && deps.settings.generation.usePresets && findPreset(deps.conv.modelId)?.foldSystemPrompt) {
    history = foldSystemIntoFirstUser(system, history);
    system = undefined;
  }

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    // `reasoning` is only set for models that may think (see effectiveThink): Ollama 400s otherwise, and an
    // explicit false matters because thinking models (qwen3, deepseek-r1…) think when the flag is omitted.
    const req: ChatRequest = { ...params, model: deps.conv.modelId, stream: true, messages: history };
    if (system) req.system = system;
    if (tools.length) req.tools = tools.map((t) => t.definition);

    const acc = createToolCallAccumulator();
    let sawToolCall = false;
    let finishReason = "stop";
    let reasoningStart: number | undefined;
    let errored = false;

    // Text/reasoning parts for this round are appended after any earlier tool_call parts.
    let textPart: Extract<Part, { type: "text" }> | undefined;
    let reasoningPart: Extract<Part, { type: "reasoning" }> | undefined;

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
          case "usage":
            setMeta({
              ...(ev.tokensIn !== undefined ? { tokensIn: ev.tokensIn } : {}),
              ...(ev.tokensOut !== undefined ? { tokensOut: ev.tokensOut } : {}),
            });
            if (ev.evalMs !== undefined && ev.evalMs > 0) evalMs = ev.evalMs;
            break;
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
    }));
    assistant.parts.push(...callParts);
    deps.onAssistant(assistant);

    const results = await Promise.all(
      calls.map(async (c, i) => {
        if (c.parseError) return { content: `Error: ${c.parseError}`, isError: true, part: callParts[i] };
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

    if (deps.signal.aborted) return finish({ finishReason: "aborted" });
  }

  return finish({
    error: `Tool loop limit reached (${MAX_TOOL_ROUNDS} rounds). The model kept calling tools without answering.`,
    finishReason: "tool_loop_limit",
  });
}
