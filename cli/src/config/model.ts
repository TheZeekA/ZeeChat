// Which model a session uses, and the per-model context choices for agent work.

import { resolveParams } from "../../../src/engine/params";
import { isOllamaCloud } from "../../../src/engine/providers";
import type { GenParams, ProviderConfig, Settings } from "../../../src/engine/types";
import type { LoadedConfig } from "./load";
import type { ZSettings } from "../settings/schema";
import type { CliState, ModelRef } from "./state";

/** Local context windows below this get a warning: too small for reading files and running tools. */
export const SMALL_CONTEXT = 16384;

function has(cfg: LoadedConfig, providerId: string | undefined, modelId: string | undefined): ModelRef | undefined {
  if (!providerId || !modelId) return undefined;
  const p = cfg.providers.find((x) => x.cfg.id === providerId);
  return p?.cfg.models.some((m) => m.id === modelId) ? { providerId, modelId } : undefined;
}

const SETTINGS_ID = "settings:";

/** `<provider name or id>/<model id>`; model ids may contain "/" themselves, so every split is tried. */
export function resolveModelName(cfg: LoadedConfig, flag: string): ModelRef | undefined {
  for (let i = flag.indexOf("/"); i > 0; i = flag.indexOf("/", i + 1)) {
    const who = flag.slice(0, i).trim().toLowerCase();
    const modelId = flag.slice(i + 1).trim();
    for (const { cfg: p } of cfg.providers) {
      // A settings provider (`settings:<key>`) also answers to its key in the settings file.
      const key = p.id.startsWith(SETTINGS_ID) ? p.id.slice(SETTINGS_ID.length).toLowerCase() : undefined;
      if (p.id.toLowerCase() !== who && p.name.trim().toLowerCase() !== who && key !== who) continue;
      const found = has(cfg, p.id, modelId);
      if (found) return found;
    }
  }
  return undefined;
}

/** The settings' `small_model` (summaries, titles): undefined when unset or naming nothing available. */
export function smallModelOf(cfg: LoadedConfig, settings: ZSettings): ModelRef | undefined {
  const name = settings.small_model?.trim();
  return name ? resolveModelName(cfg, name) : undefined;
}

/**
 * Launch model:`--model <provider>/<model>` (undefined when it names nothing known), else the
 * settings files' `model`, else the model last used in the terminal, else the desktop default,
 * else the first enabled model. A settings `model` that names nothing available (its provider was
 * hidden, skipped or not trusted) falls through, with one `notice` saying so.
 */
export function pickModel(cfg: LoadedConfig, state: CliState, flag?: string, notice?: (text: string) => void): ModelRef | undefined {
  if (flag !== undefined) return resolveModelName(cfg, flag);
  const wanted = cfg.settingsModel;
  if (wanted) {
    const found = resolveModelName(cfg, wanted.name);
    if (found) return found;
    const next = fallback(cfg, state);
    if (next && notice) notice(`Model "${wanted.name}" from ${wanted.source} isn't available; using ${modelName(cfg, next)}.`);
    return next;
  }
  return fallback(cfg, state);
}

/** `<provider name>/<model id>` for messages. */
export function modelName(cfg: LoadedConfig, ref: ModelRef): string {
  const p = cfg.providers.find((x) => x.cfg.id === ref.providerId)?.cfg;
  return `${p?.name || ref.providerId}/${ref.modelId}`;
}

function fallback(cfg: LoadedConfig, state: CliState): ModelRef | undefined {
  const last = state.lastModel;
  const fromState = has(cfg, last?.providerId, last?.modelId);
  if (fromState) return fromState;
  const def = has(cfg, cfg.settings.defaultProviderId, cfg.settings.defaultModelId);
  if (def) return def;
  for (const { cfg: p } of cfg.providers) {
    if (p.models.length) return { providerId: p.id, modelId: p.models[0].id };
  }
  return undefined;
}

/** max_tokens for agent turns on Anthropic models (streamed, so no HTTP timeout concern). */
export const ANTHROPIC_AGENT_MAX_TOKENS = 64000;

/**
 * Per-session params for the agent: Anthropic models get a reply cap with room for thinking; Ollama Cloud gets the model's whole window (no local memory to
 * protect) unless the user set a context length themselves; everything else keeps the desktop's
 * window (a different num_ctx would make a local server reload the model).
 */
export function agentConvParams(p: ProviderConfig, modelId: string, settings: Settings): GenParams | undefined {
  // Claude (Sonnet/Opus 5.x and later) always thinks, and the thinking counts against max_tokens; the
  // adapter's 8192 default runs out on bigger jobs and leaves an empty reply (stop reason max_tokens).
  // Streaming replies can take a larger cap. A max tokens the user set in the desktop app wins.
  if (p.kind === "anthropic") {
    const model = p.models.find((m) => m.id === modelId);
    if (resolveParams({ modelId, model, settings }).maxTokens) return undefined;
    return { maxTokens: ANTHROPIC_AGENT_MAX_TOKENS };
  }
  if (!isOllamaCloud(p)) return undefined;
  const model = p.models.find((m) => m.id === modelId);
  if (!model?.contextLength || model.contextLength <= 0) return undefined;
  if (resolveParams({ modelId, model, settings }).numCtx) return undefined;
  return { numCtx: model.contextLength };
}

/** One-time warning for a local model whose window is too small for agent work. */
export function smallContextWarning(limit: number | undefined, local: boolean): string | undefined {
  if (!local || limit === undefined || limit >= SMALL_CONTEXT) return undefined;
  return (
    `This model's context window is ${limit.toLocaleString("en-US")} tokens, which is small for agent work. ` +
    "Raise it in ZeeChat → Settings → General → Default context length."
  );
}
