// Warm-up on model select: Ollama loads a model on its first request, which can take many seconds;
// loading it as soon as it is picked hides that. LM Studio (JIT) and llama.cpp need nothing.

import { requestParams } from "../params";
import type { Conversation, ProviderConfig, Settings } from "../types";
import { ollamaManager } from "./ollama";

export const shouldPreload = (cfg: Pick<ProviderConfig, "kind">, settings: Pick<Settings, "preloadOnSelect">) =>
  cfg.kind === "ollama" && settings.preloadOnSelect !== false;

/**
 * Loads `modelId` with the same num_ctx and keep_alive the chat will send (a different num_ctx would
 * make Ollama reload on the first message). Resolves false when skipped or when the server refused.
 */
export async function warmUp(
  cfg: ProviderConfig,
  modelId: string,
  settings: Settings,
  apiKey?: string,
  conv?: Pick<Conversation, "params">,
): Promise<boolean> {
  if (!shouldPreload(cfg, settings)) return false;
  const { numCtx, keepAlive } = requestParams(cfg, modelId, settings, conv);
  try {
    await ollamaManager(cfg, apiKey).load!(modelId, { contextLength: numCtx, keepAlive });
    return true;
  } catch {
    return false;
  }
}
