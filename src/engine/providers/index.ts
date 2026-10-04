import type { ProviderAdapter, ProviderConfig, ProviderFlavor, ProviderKind } from "../types";
import { openaiAdapter } from "./openai";
import { ollamaAdapter } from "./ollama";
import { anthropicAdapter } from "./anthropic";
import { geminiAdapter } from "./gemini";

const registry: Partial<Record<ProviderKind, ProviderAdapter>> = {
  openai: openaiAdapter,
  ollama: ollamaAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
};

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
  { id: "llamacpp", name: "llama.cpp server", kind: "openai", baseUrl: "http://localhost:8080/v1", needsKey: false, flavor: "llamacpp" },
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
