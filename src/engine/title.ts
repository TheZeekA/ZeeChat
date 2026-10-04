// Generates a short conversation title from the first user message.

import { isLlamaServerProvider } from "./flavor";
import type { ChatRequest, ProviderAdapter, ProviderConfig } from "./types";

/**
 * llama.cpp doesn't report whether a model thinks, and a thinking template (Qwen3…) thinks unless told
 * otherwise: side requests (titles, summaries) always send enable_thinking: false there.
 */
export const thinksUnasked = (cfg: Pick<ProviderConfig, "kind" | "flavor">) => isLlamaServerProvider(cfg);

const MAX_WORDS = 6;

export function cleanTitle(raw: string): string {
  let t = raw.trim().split("\n")[0].trim();
  t = t.replace(/^(title|chat title)\s*:\s*/i, "");
  t = t.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "");
  t = t.replace(/[.!?,;:]+$/g, "").trim();
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length > MAX_WORDS) t = words.slice(0, MAX_WORDS).join(" ").replace(/[,;:]+$/, "");
  return t;
}

export function fallbackTitle(userText: string): string {
  const t = userText.replace(/\s+/g, " ").trim();
  if (!t) return "New chat";
  return t.length > 40 ? `${t.slice(0, 40)}…` : t;
}

export async function generateTitle(
  adapter: ProviderAdapter,
  cfg: ProviderConfig,
  apiKey: string | undefined,
  model: string,
  firstUserText: string,
  signal: AbortSignal,
  /**
   * Request params to keep in line with the chat (Ollama reloads the model if num_ctx differs). `reasoning`
   * is forced off when present: a thinking model would spend the small token budget on its reasoning.
   */
  pinned?: Pick<ChatRequest, "numCtx" | "keepAlive" | "reasoning">,
): Promise<string> {
  const req: ChatRequest = {
    ...(pinned?.numCtx !== undefined ? { numCtx: pinned.numCtx } : {}),
    ...(pinned?.keepAlive !== undefined ? { keepAlive: pinned.keepAlive } : {}),
    ...(pinned?.reasoning !== undefined || thinksUnasked(cfg) ? { reasoning: false } : {}),
    model,
    stream: true,
    maxTokens: 32,
    temperature: 0.2,
    messages: [
      {
        id: "title-req",
        conversationId: "title",
        role: "user",
        createdAt: Date.now(),
        parts: [
          {
            type: "text",
            text:
              "Write a concise title (at most 6 words, no quotes, no trailing period) for a chat that starts with this message:\n\n" +
              `${firstUserText.slice(0, 2000)}\n\nReply with the title only.`,
          },
        ],
      },
    ],
  };
  try {
    let out = "";
    for await (const ev of adapter.chat(cfg, apiKey, req, signal)) {
      if (ev.type === "text") out += ev.delta;
      else if (ev.type === "error") return fallbackTitle(firstUserText);
    }
    const cleaned = cleanTitle(out);
    return cleaned || fallbackTitle(firstUserText);
  } catch {
    return fallbackTitle(firstUserText);
  }
}
