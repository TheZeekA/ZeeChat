// Server flavors that speak llama.cpp's llama-server dialect.

import type { ProviderConfig, ProviderFlavor } from "./types";

/**
 * llama.cpp's llama-server, directly (`llamacpp`) or behind llama-swap (`llamaswap`, which forwards the
 * request body untouched to the llama-server it starts for the requested model). Both get the same
 * request extras (samplers, cache_prompt, chat_template_kwargs, prefill, id_slot…).
 */
export const isLlamaServer = (flavor: ProviderFlavor | undefined) => flavor === "llamacpp" || flavor === "llamaswap";

/** An OpenAI-compatible provider whose server is llama-server (directly or via llama-swap). */
export const isLlamaServerProvider = (cfg: Pick<ProviderConfig, "kind" | "flavor">) => cfg.kind === "openai" && isLlamaServer(cfg.flavor);
