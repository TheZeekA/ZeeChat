// Picks the model manager for a local provider, feature-detecting what its server supports.

import { isOllamaCloud } from "../providers";
import { serverRoot } from "../providers/openai";
import type { ProviderConfig } from "../types";
import { headersFor, tryGetJson, type Endpoint } from "./common";
import { isRouterListing, llamaRouterManager, llamaSingleManager } from "./llamacpp";
import { llamaSwapManager } from "./llamaswap";
import { lmStudioManager, lmStudioV0Manager } from "./lmstudio";
import { ollamaManager } from "./ollama";
import type { ModelManager } from "./types";

export * from "./types";
export { ollamaManager, DEFAULT_KEEP_ALIVE } from "./ollama";

/** Providers the Models tab manages: Ollama, llama.cpp, llama-swap and LM Studio. */
export const isManagedProvider = (p: Pick<ProviderConfig, "kind" | "flavor"> & { baseUrl?: string }) =>
  (p.kind === "ollama" && !isOllamaCloud(p)) || (p.kind === "openai" && (p.flavor === "llamacpp" || p.flavor === "llamaswap" || p.flavor === "lmstudio"));

export const BACKEND_LABEL: Record<ModelManager["backend"], string> = {
  ollama: "Ollama",
  "llamacpp-router": "llama.cpp (router mode)",
  "llamacpp-single": "llama.cpp (single model)",
  lmstudio: "LM Studio",
  "lmstudio-v0": "LM Studio (legacy API)",
  llamaswap: "llama-swap",
};

/**
 * The manager for `cfg`, or undefined for providers that aren't managed. For llama.cpp, router mode is
 * detected by `GET {root}/models` answering entries with a `status`; LM Studio falls back to the
 * read-only v0 listing when /api/v1/models isn't there.
 */
export async function createManager(cfg: ProviderConfig, apiKey?: string): Promise<ModelManager | undefined> {
  if (cfg.kind === "ollama") return isOllamaCloud(cfg) ? undefined : ollamaManager(cfg, apiKey);
  if (cfg.kind !== "openai") return undefined;
  const ep: Endpoint = { root: serverRoot(cfg.baseUrl), headers: headersFor(cfg, apiKey) };
  if (cfg.flavor === "llamacpp") {
    return isRouterListing(await tryGetJson(ep, "/models")) ? llamaRouterManager(ep) : llamaSingleManager(ep);
  }
  if (cfg.flavor === "llamaswap") return llamaSwapManager(cfg, apiKey, ep);
  if (cfg.flavor === "lmstudio") {
    const v1 = await tryGetJson<{ models?: unknown }>(ep, "/api/v1/models");
    return Array.isArray(v1?.models) ? lmStudioManager(ep) : lmStudioV0Manager(ep);
  }
  return undefined;
}
