// Generation-parameter resolution: preset → global settings → per model → per chat (later wins),
// plus the provider capability tables the UI and runner share.

import { findPreset, presetParams } from "./presets";
import { isLlamaServer, isLlamaServerProvider } from "./flavor";
import { isOllamaCloud } from "./providers";
import type { ChatRequest, Conversation, GenParams, ModelInfo, ProviderConfig, ProviderFlavor, ProviderKind, Settings, ThinkSetting } from "./types";

export type ParamKey = keyof GenParams;

export const GEN_PARAM_KEYS: readonly ParamKey[] = [
  "temperature",
  "topP",
  "topK",
  "minP",
  "repeatPenalty",
  "repeatLastN",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "stop",
  "maxTokens",
  "numCtx",
  "keepAlive",
  "think",
  "reasoningBudget",
  "dryMultiplier",
  "dryBase",
  "dryAllowedLength",
  "xtcProbability",
  "xtcThreshold",
  "topNSigma",
  "responseFormat",
];

export const FALLBACK_NUM_CTX = 8192;

/** Copies only the GenParams keys that are set (drops undefined/null and app-only settings keys). */
export function pickGenParams(src: object | undefined | null): GenParams {
  const out: Record<string, unknown> = {};
  if (!src) return out;
  const rec = src as Record<string, unknown>;
  for (const k of GEN_PARAM_KEYS) {
    const v = rec[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out as GenParams;
}

/** Normalises a layer for storage: unknown/empty keys dropped; undefined when nothing is left. */
export function cleanParams<T extends GenParams>(p: T | undefined): T | undefined {
  if (!p) return undefined;
  const out = { ...p } as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) {
    if (v === undefined || v === null || (typeof v === "number" && Number.isNaN(v)) || (Array.isArray(v) && v.length === 0) || v === "") {
      delete out[k];
    }
  }
  return Object.keys(out).length ? (out as T) : undefined;
}

/** Merges layers left to right; a key that is undefined in a later layer inherits the earlier value. */
export function mergeParams(...layers: Array<GenParams | undefined>): GenParams {
  const out: GenParams = {};
  for (const layer of layers) Object.assign(out, pickGenParams(layer));
  return out;
}

/**
 * The think setting actually sent. Models known not to think never get one (Ollama 400s); models
 * known to think default to the "Show reasoning" switch, since they think when the flag is omitted.
 */
export function effectiveThink(think: ThinkSetting | undefined, model: ModelInfo | undefined, settings: Settings): ThinkSetting | undefined {
  if (model?.reasoning === false) return undefined;
  if (think !== undefined) return think;
  return model?.reasoning === true ? settings.generation.streamReasoning : undefined;
}

export interface ResolveInput {
  modelId: string;
  model?: ModelInfo;
  settings: Settings;
  /** Per-chat layer (`Conversation.params`). */
  chat?: GenParams;
}

/** Final generation params for one request. Pure; `think` is resolved via effectiveThink(). */
export function resolveParams({ modelId, model, settings, chat }: ResolveInput): GenParams {
  const upper = mergeParams(settings.generation, model?.params, chat);
  const think = effectiveThink(upper.think, model, settings);
  const preset = settings.generation.usePresets ? findPreset(modelId) : undefined;
  const out = mergeParams(presetParams(preset, think), upper);
  if (think === undefined) delete out.think;
  else out.think = think;
  return out;
}

/**
 * The context window for a model: explicit numCtx, else min(model max, global default). It depends only
 * on settings and the model, so it is pinned per model; Ollama reloads the model whenever it changes.
 */
export function contextWindowFor(params: GenParams, model: ModelInfo | undefined, settings: Settings): number {
  if (params.numCtx && params.numCtx > 0) return Math.round(params.numCtx);
  const def = settings.generation.defaultNumCtx > 0 ? settings.generation.defaultNumCtx : FALLBACK_NUM_CTX;
  return model?.contextLength && model.contextLength > 0 ? Math.min(model.contextLength, def) : def;
}

/**
 * The window the context meter and overflow policy work against. Explicit numCtx wins. Ollama and
 * LM Studio get the window we request/assume (contextWindowFor); Ollama Cloud is hosted (below); llama.cpp's is fixed by the server
 * (`/props` n_ctx → contextLength; llama-swap: the listing's n_ctx / the running `--ctx-size`, last known value). Hosted APIs only have one when the provider reports it — without
 * one, nothing is trimmed (never cut a 128k-token cloud chat down to the local default).
 */
export function contextLimitFor(
  cfg: Pick<ProviderConfig, "kind" | "flavor" | "models"> & { baseUrl?: string },
  modelId: string,
  settings: Settings,
  conv?: Pick<Conversation, "params">,
): number | undefined {
  const model = cfg.models.find((m) => m.id === modelId);
  const resolved = resolveParams({ modelId, model, settings, chat: conv?.params });
  if (resolved.numCtx && resolved.numCtx > 0) return Math.round(resolved.numCtx);
  if ((cfg.kind === "ollama" && !isOllamaCloud(cfg)) || (cfg.kind === "openai" && cfg.flavor === "lmstudio")) return contextWindowFor(resolved, model, settings);
  if (isLlamaServerProvider(cfg)) return model?.contextLength || contextWindowFor(resolved, model, settings);
  return model?.contextLength && model.contextLength > 0 ? model.contextLength : undefined;
}

// ---- provider capabilities ---------------------------------------------------

const STANDARD: ParamKey[] = ["temperature", "maxTokens", "numCtx", "think", "topP", "presencePenalty", "frequencyPenalty", "seed", "stop", "responseFormat"];
const LOCAL_SAMPLERS: ParamKey[] = ["topK", "minP", "repeatPenalty"];

/** Which params a provider actually transmits (the UI hides the rest). */
export function supportedParams(kind: ProviderKind, flavor?: ProviderFlavor): ReadonlySet<ParamKey> {
  switch (kind) {
    case "ollama":
      return new Set<ParamKey>([...STANDARD, "topK", "minP", "repeatPenalty", "repeatLastN", "keepAlive"]);
    case "anthropic":
      return new Set<ParamKey>(["temperature", "maxTokens", "numCtx", "topP", "topK", "stop"]);
    case "gemini":
      return new Set<ParamKey>([...STANDARD, "topK"]);
    case "openai":
      if (isLlamaServer(flavor)) {
        return new Set<ParamKey>([
          ...STANDARD,
          ...LOCAL_SAMPLERS,
          "repeatLastN",
          "dryMultiplier",
          "dryBase",
          "dryAllowedLength",
          "xtcProbability",
          "xtcThreshold",
          "topNSigma",
        ]);
      }
      if (flavor === "lmstudio") return new Set<ParamKey>([...STANDARD, ...LOCAL_SAMPLERS]);
      return new Set<ParamKey>(STANDARD);
  }
}
export const REASONING_SERIES_RE = /^(o[1-9](-|$)|gpt-5)/i;

const EFFORT_RANK = ["minimal", "low", "medium", "high", "xhigh", "max"];
const effortRank = (l: string) => EFFORT_RANK.indexOf(l) + 1 || EFFORT_RANK.length + 1;

/** Distinct, lower-cased effort levels ordered low → high (unknown names last). */
export function sortEffortLevels(levels: string[]): string[] {
  return [...new Set(levels.map((l) => l.toLowerCase()))].sort((a, b) => effortRank(a) - effortRank(b));
}

/**
 * The levels a chat template listed when it rejected the requested effort ("Unexpected reasoning effort high.
 * Supported types are xhigh (default), medium, and low."), or undefined for any other error.
 */
export function rejectedEffortLevels(message: string): string[] | undefined {
  const m = /reasoning effort[\s\S]*?supported (?:types|values|levels|efforts)\s*(?:are\b|:)\s*:?\s*([^.\n]+)/i.exec(message);
  if (!m) return undefined;
  const levels = sortEffortLevels(m[1].replace(/\([^)]*\)/g, "").split(/,|\bor\b|\band\b/i).map((l) => l.trim().replace(/^['"]|['"]$/g, "")).filter((l) => /^[\w-]+$/.test(l)));
  return levels.length ? levels : undefined;
}

/** Effort levels offered in the think picker (empty = on/off only). */
export function thinkLevelsFor(kind: ProviderKind, flavor: ProviderFlavor | undefined, model: ModelInfo | undefined, modelId: string): string[] {
  if (model?.thinkLevels?.length) return model.thinkLevels;
  if (kind === "openai" && (isLlamaServer(flavor) || REASONING_SERIES_RE.test(modelId))) return ["low", "medium", "high"];
  return [];
}

/** Whether a think control makes sense for this model at all. */
export function canThink(kind: ProviderKind, flavor: ProviderFlavor | undefined, model: ModelInfo | undefined, modelId: string): boolean {
  if (model?.reasoning === false && !model.thinkLevels?.length) return false;
  if (kind === "anthropic") return false; // extended thinking not wired up yet
  return model?.reasoning === true || thinkLevelsFor(kind, flavor, model, modelId).length > 0 || isLlamaServer(flavor);
}

/**
 * Whether a per-model reasoning budget can be honoured: Gemini enforces it itself (thinkingBudget); a thinking
 * model on a local server has its thinking ended once it passes the budget — llama.cpp / llama-swap through
 * the reasoning control, Ollama / LM Studio by stopping and continuing without thinking. Hosted
 * OpenAI-compatible APIs can do neither; Anthropic thinking isn't wired up.
 */
export function reasoningBudgetSupported(kind: ProviderKind, flavor: ProviderFlavor | undefined, model: ModelInfo | undefined, modelId: string): boolean {
  if (kind === "gemini") return true;
  const endable = kind === "ollama" || (kind === "openai" && (isLlamaServer(flavor) || flavor === "lmstudio"));
  return endable && canThink(kind, flavor, model, modelId);
}

/**
 * Ollama, and any model whose levels are known (a llama.cpp chat template's own list), only accept the
 * level strings declared; anything else degrades to plain "on" (the model's default effort).
 */
export function normalizeThink(think: ThinkSetting | undefined, kind: ProviderKind, model: ModelInfo | undefined): ThinkSetting | undefined {
  if (typeof think !== "string" || (kind !== "ollama" && !model?.thinkLevels?.length)) return think;
  return model?.thinkLevels?.includes(think) ? think : true;
}

// ---- request assembly --------------------------------------------------------

/**
 * The request-level params for a conversation's model: resolved layers + the pinned context window.
 * Shared by the agent loop and side requests (titles) so Ollama never sees a different num_ctx.
 */
export function requestParams(
  cfg: ProviderConfig,
  modelId: string,
  settings: Settings,
  conv?: Pick<Conversation, "params">,
): Omit<ChatRequest, "model" | "messages" | "stream"> {
  const model = cfg.models.find((m) => m.id === modelId);
  const { think, ...params } = resolveParams({ modelId, model, settings, chat: conv?.params });
  const out: Omit<ChatRequest, "model" | "messages" | "stream"> = { ...params };
  // Ollama Cloud sizes the window itself: only an explicit numCtx is sent, never the local default.
  if (!isOllamaCloud(cfg)) out.numCtx = contextWindowFor(params, model, settings);
  const reasoning = normalizeThink(think, cfg.kind, model);
  if (reasoning !== undefined) out.reasoning = reasoning;
  return out;
}

/** Tool-call temperature used when `settings.generation.toolTemperature` is unset. */
export const DEFAULT_TOOL_TEMPERATURE = 0.3;

/**
 * Temperature for the rounds that follow a tool result: local providers only (small models call tools
 * more reliably when cooler), never when the chat pins its own temperature, and never above the
 * temperature the request would use anyway. Undefined = leave the request alone.
 */
export function toolRoundTemperature(
  local: boolean,
  settings: Settings,
  conv: Pick<Conversation, "params"> | undefined,
  resolved: number | undefined,
): number | undefined {
  if (!local || conv?.params?.temperature !== undefined) return undefined;
  const setting = settings.generation.toolTemperature;
  if (setting === null) return undefined;
  const target = setting ?? DEFAULT_TOOL_TEMPERATURE;
  if (typeof target !== "number" || !Number.isFinite(target) || target < 0) return undefined;
  return resolved !== undefined && resolved < target ? resolved : target;
}
