// Summaries for the `summarize` overflow policy: condenses the messages that no longer fit the context
// window (plus the previous summary, if any) into one short summary. The target is any provider/model:
// the "Background tasks model" (Settings → General) when set, else the chat's own (see stores/chat.ts).

import { estimateTokens, promptTextOf } from "./context";
import { thinksUnasked } from "./title";
import type { ChatRequest, Message, ProviderAdapter, ProviderConfig } from "./types";

export interface SummaryTarget {
  adapter: ProviderAdapter;
  cfg: ProviderConfig;
  apiKey?: string;
  modelId: string;
  /**
   * Request params to keep in line with how the model is already loaded (Ollama reloads it when num_ctx
   * changes); `reasoning` is forced off when present.
   */
  params?: Pick<ChatRequest, "numCtx" | "keepAlive" | "reasoning">;
}

export const SUMMARY_SYSTEM =
  "You condense chat transcripts. Write a compact summary of the conversation below so it can replace it: " +
  "keep facts, names, numbers, decisions, the user's goals and preferences, open questions and any code or data that later " +
  "messages may rely on. Write in the conversation's language, in plain prose or short bullet points. " +
  "Reply with the summary only.";

const ROLE_LABEL: Record<Message["role"], string> = { user: "User", assistant: "Assistant", tool: "Tool result", system: "System" };

/** Renders messages as a plain transcript, shortening each one evenly when the whole would exceed `maxChars`. */
export function transcriptOf(messages: Message[], maxChars: number): string {
  if (maxChars <= 0) return "";
  const entries = messages
    .map((m) => ({ role: ROLE_LABEL[m.role], text: promptTextOf(m).trim() }))
    .filter((e) => e.text);
  const total = entries.reduce((n, e) => n + e.text.length, 0);
  // Labels and separators add overhead, so trim each message to a share and then cap the result:
  // with many dropped messages a per-message floor would otherwise blow past the context budget.
  const per = total > maxChars && entries.length ? Math.max(1, Math.floor(maxChars / entries.length)) : Infinity;
  let out = entries.map((e) => `${e.role}: ${e.text.length > per ? `${e.text.slice(0, per)} […]` : e.text}`).join("\n\n");
  if (out.length > maxChars) {
    out = `${out.slice(0, Math.max(0, maxChars - 3)).trimEnd()} […]`;
    if (out.length > maxChars) out = out.slice(0, maxChars);
  }
  return out;
}

/**
 * Summarises `messages` (folding in `previous`, a summary of what came before them). Throws when the
 * model fails or returns nothing, so callers can fall back to plain truncation.
 */
export async function summarizeMessages(
  target: SummaryTarget,
  messages: Message[],
  previous: string | undefined,
  signal: AbortSignal,
  maxTokens: number,
): Promise<string> {
  const numCtx = target.params?.numCtx ?? 8192;
  // Leave room for the instructions, the previous summary and the reply; ~3 chars/token to be safe.
  const room = Math.max(2000, (numCtx - maxTokens - 600 - estimateTokens(previous)) * 3);
  let text = "";
  if (previous) text += `Summary of what came before:\n${previous.trim()}\n\n`;
  text += `Transcript to add to it:\n\n${transcriptOf(messages, room)}`;

  const req: ChatRequest = {
    model: target.modelId,
    stream: true,
    system: SUMMARY_SYSTEM,
    temperature: 0.2,
    maxTokens,
    messages: [{ id: "summary-req", conversationId: "summary", role: "user", createdAt: Date.now(), parts: [{ type: "text", text }] }],
  };
  if (target.params?.numCtx !== undefined) req.numCtx = target.params.numCtx;
  if (target.params?.keepAlive !== undefined) req.keepAlive = target.params.keepAlive;
  if (target.params?.reasoning !== undefined || thinksUnasked(target.cfg)) req.reasoning = false;

  let out = "";
  for await (const ev of target.adapter.chat(target.cfg, target.apiKey, req, signal)) {
    if (ev.type === "text") out += ev.delta;
    else if (ev.type === "error") throw new Error(ev.message);
  }
  const summary = out.trim();
  if (!summary) throw new Error("The model returned an empty summary.");
  return summary;
}
