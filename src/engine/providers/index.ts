import type { ProviderAdapter, ProviderConfig, ProviderFlavor, ProviderKind } from "../types";
import { openaiAdapter } from "./openai";
import { ollamaAdapter } from "./ollama";
import { anthropicAdapter, anthropicPrefillSupported } from "./anthropic";
import { geminiAdapter } from "./gemini";
import { isLlamaServer } from "../flavor";

const registry: Partial<Record<ProviderKind, ProviderAdapter>> = {
  openai: openaiAdapter,
  ollama: ollamaAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
};

/**
 * Whether the provider can continue a partial reply (assistant prefill): Ollama, llama.cpp (also behind llama-swap) and LM Studio
 * continue a trailing assistant message, Anthropic natively (Claude models before 4.6 only; newer ones
 * reject it), Gemini a trailing model turn. Hosted OpenAI-compatible APIs answer it instead, so Continue /
 * "Start reply with…" are hidden for them.
 */
export function canContinue(cfg: Pick<ProviderConfig, "kind" | "flavor">, modelId: string): boolean {
  if (cfg.kind === "openai") return isLlamaServer(cfg.flavor) || cfg.flavor === "lmstudio";
  if (cfg.kind === "anthropic") return anthropicPrefillSupported(modelId);
  return cfg.kind === "ollama" || cfg.kind === "gemini";
}

/** Allows extra adapters (e.g. MCP-backed) to be registered at runtime. */
export function registerAdapter(adapter: ProviderAdapter) {
  registry[adapter.kind] = adapter;
}

export function getAdapter(kind: ProviderKind): ProviderAdapter {
  const a = registry[kind];
  if (!a) throw new Error(`No adapter for provider kind "${kind}"`);
  return a;
}

export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  ollama: "http://localhost:11434",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
};

export const defaultBaseUrl = (kind: ProviderKind) => DEFAULT_BASE_URLS[kind];

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  needsKey: boolean;
  keyUrl?: string;
  headers?: Record<string, string>;
  /** Server flavor for OpenAI-compatible presets; undefined = detect on Test connection / Refresh models. */
  flavor?: ProviderFlavor;
}

export const PRESETS: ProviderPreset[] = [
  { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://localhost:11434", needsKey: false },
  { id: "ollamacloud", name: "Ollama Cloud", kind: "ollama", baseUrl: "https://ollama.com", needsKey: true, keyUrl: "https://ollama.com/settings/keys" },
  { id: "llamacpp", name: "llama.cpp server", kind: "openai", baseUrl: "http://localhost:8080/v1", needsKey: false, flavor: "llamacpp" },
  { id: "llamaswap", name: "llama-swap", kind: "openai", baseUrl: "http://localhost:8080/v1", needsKey: false, flavor: "llamaswap" },
  { id: "lmstudio", name: "LM Studio", kind: "openai", baseUrl: "http://localhost:1234/v1", needsKey: false, flavor: "lmstudio" },
  { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", needsKey: true, flavor: "generic", keyUrl: "https://platform.openai.com/api-keys" },
  { id: "anthropic", name: "Anthropic (Claude)", kind: "anthropic", baseUrl: "https://api.anthropic.com", needsKey: true, keyUrl: "https://console.anthropic.com/settings/keys" },
  { id: "gemini", name: "Google Gemini", kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com", needsKey: true, keyUrl: "https://aistudio.google.com/apikey" },
  { id: "openrouter", name: "OpenRouter", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", needsKey: true, flavor: "generic", keyUrl: "https://openrouter.ai/keys", headers: { "HTTP-Referer": "https://zeechat.app", "X-Title": "ZeeChat" } },
  { id: "groq", name: "Groq", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", needsKey: true, flavor: "generic", keyUrl: "https://console.groq.com/keys" },
  { id: "mistral", name: "Mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", needsKey: true, flavor: "generic", keyUrl: "https://console.mistral.ai/api-keys" },
  { id: "deepseek", name: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com/v1", needsKey: true, flavor: "generic", keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "xai", name: "xAI (Grok)", kind: "openai", baseUrl: "https://api.x.ai/v1", needsKey: true, flavor: "generic", keyUrl: "https://console.x.ai" },
  { id: "together", name: "Together AI", kind: "openai", baseUrl: "https://api.together.xyz/v1", needsKey: true, flavor: "generic", keyUrl: "https://api.together.ai/settings/api-keys" },
  { id: "custom", name: "Custom OpenAI-compatible", kind: "openai", baseUrl: "http://localhost:8000/v1", needsKey: false },
];

/** Flavor implied by a known preset URL (hosted APIs are generic; never probe them). */
export function presetFlavor(p: Pick<ProviderConfig, "kind" | "baseUrl">): ProviderFlavor | undefined {
  if (p.kind !== "openai") return undefined;
  const url = p.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return PRESETS.find((x) => x.kind === "openai" && x.baseUrl.toLowerCase() === url)?.flavor;
}

/** True for loopback, private-LAN and `.local` hosts (where a local server, not a hosted API, lives). */
export function isLocalUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1" || host === "0.0.0.0") return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return /^f[cd][0-9a-f]{2}:/.test(host) || host.startsWith("fe80:");
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/**
 * Providers saved before v2 have no flavor, and ones detected before llama-swap support was added were
 * stored as "generic". An OpenAI-compatible one on a local/LAN address may be llama.cpp, llama-swap or
 * LM Studio, so it is worth one detection pass per session (hosted URLs never are probed).
 */
export const needsFlavorDetection = (p: Pick<ProviderConfig, "kind" | "flavor" | "baseUrl">) =>
  p.kind === "openai" && (p.flavor === undefined || p.flavor === "generic") && isLocalUrl(p.baseUrl);

/** Whether Refresh models / Test connection should (re-)identify the server: unknown, or any local URL. */
export const shouldDetectFlavor = (p: Pick<ProviderConfig, "kind" | "flavor" | "baseUrl">) =>
  p.kind === "openai" && (p.flavor === undefined || isLocalUrl(p.baseUrl));

/** Ollama's hosted API (ollama.com): the Ollama API, but no local models to pull, load or fit in VRAM. */
export function isOllamaCloud(cfg: Pick<ProviderConfig, "kind"> & { baseUrl?: string }): boolean {
  if (cfg.kind !== "ollama" || !cfg.baseUrl) return false;
  try {
    const host = new URL(cfg.baseUrl.trim()).hostname.toLowerCase();
    return host === "ollama.com" || host.endsWith(".ollama.com");
  } catch {
    return false;
  }
}

/** A server on this machine or the LAN: Ollama, llama.cpp / llama-swap / LM Studio, or any provider on a local URL. */
export const isLocalProvider = (cfg: Pick<ProviderConfig, "kind" | "flavor" | "baseUrl">) =>
  (cfg.kind === "ollama" && !isOllamaCloud(cfg)) || (cfg.kind === "openai" && (isLlamaServer(cfg.flavor) || cfg.flavor === "lmstudio")) || isLocalUrl(cfg.baseUrl);
