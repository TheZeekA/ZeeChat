// Warm-up on model select: Ollama and llama-swap load a model on its first request, which can take many
// seconds; loading it as soon as it is picked hides that. LM Studio (JIT) and llama.cpp need nothing.
// Only ever called when the user explicitly picks a model (ModelPicker), never in the background.

import { requestParams } from "../params";
import type { Conversation, ProviderConfig, Settings } from "../types";
import { invalidateRunning, modelPath, runningModels } from "../llamaswap";
import { isOllamaCloud } from "../providers";
import { serverRoot } from "../providers/common";
import { headersFor, send } from "./common";
import { ollamaManager } from "./ollama";

export const shouldPreload = (cfg: Pick<ProviderConfig, "kind" | "flavor"> & { baseUrl?: string }, settings: Pick<Settings, "preloadOnSelect">) =>
  ((cfg.kind === "ollama" && !isOllamaCloud(cfg)) || (cfg.kind === "openai" && cfg.flavor === "llamaswap")) && settings.preloadOnSelect !== false;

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
  if (cfg.kind === "openai") {
    // llama-swap: start the model (its context size is fixed by the llama-swap config).
    try {
      const running = await runningModels(cfg, apiKey, { fresh: true });
      if (running?.has(modelId)) return true;
      await send({ root: serverRoot(cfg.baseUrl), headers: headersFor(cfg, apiKey) }, "GET", `/upstream/${modelPath(modelId)}/health`, undefined, 600_000);
      invalidateRunning(cfg);
      return true;
    } catch {
      return false;
    }
  }
  const { numCtx, keepAlive } = requestParams(cfg, modelId, settings, conv);
  try {
    await ollamaManager(cfg, apiKey).load!(modelId, { contextLength: numCtx, keepAlive });
    return true;
  } catch {
    return false;
  }
}
