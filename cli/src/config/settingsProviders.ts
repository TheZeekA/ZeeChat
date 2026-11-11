// Providers written in the settings files (spec "Providers in the settings file"): terminal-only,
// shown alongside the desktop's providers, never instead of them. Kinds map onto the engine's
// adapters; models are listed explicitly (no live listing). An API key may only come from
// `{env:}` or `{file:}`: a key written in the file is refused, because a project file may be
// committed. Warnings name the file and key, never a value, and known secrets are masked on top.

import { DEFAULT_BASE_URLS } from "../../../src/engine/providers";
import type { ModelInfo, ProviderConfig, ProviderFlavor, ProviderKind } from "../../../src/engine/types";
import type { LoadedSettings } from "../settings/load";
import { maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { safeSettings } from "../trust/risky";

/** Where a settings key came from, for messages and the literal-key check. */
export interface SettingsOrigins {
  /** The file (or "command line") whose applied layer set this key path last. */
  sourceOf(path: readonly string[]): string;
  /** That source's value at the path as written in the file (before substitution). */
  rawOf(path: readonly string[]): unknown;
  /** Every secret value (`LoadedSettings.secretValues`), for masking. */
  secrets: Set<string>;
}

export interface SettingsProvider {
  cfg: ProviderConfig;
  apiKey?: string;
  fromSettings: true;
}

type Kind = NonNullable<ZSettings["providers"]>[string]["kind"];

const KINDS: Record<Kind, { kind: ProviderKind; flavor?: ProviderFlavor; baseUrl?: string }> = {
  openai: { kind: "openai", baseUrl: DEFAULT_BASE_URLS.openai },
  "openai-compatible": { kind: "openai", flavor: "generic" },
  anthropic: { kind: "anthropic", baseUrl: DEFAULT_BASE_URLS.anthropic },
  gemini: { kind: "gemini", baseUrl: DEFAULT_BASE_URLS.gemini },
  ollama: { kind: "ollama", baseUrl: DEFAULT_BASE_URLS.ollama },
  // llama-server's default port (the desktop's llama.cpp preset).
  llamacpp: { kind: "openai", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1" },
};

/** The whole value is `{env:}`/`{file:}` placeholders (whitespace between allowed): nothing written in the file. */
const PLACEHOLDERS_ONLY = /^\s*(\{(env|file):[^{}]*\}\s*)+$/;

const at = (obj: unknown, path: readonly string[]): unknown => {
  let v = obj;
  for (const k of path) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
};

/**
 * Origins over the sources that apply, as `effectiveSettings()` layers them: the highest source
 * whose applied layer (whole when trusted, else its safe settings) has the key.
 */
export function settingsOrigins(loaded: LoadedSettings): SettingsOrigins {
  const layers = loaded.sources.map((s) => ({ s, applied: s.trusted ? s.settings : safeSettings(s.settings) })).reverse();
  const find = (path: readonly string[]) => layers.find((l) => at(l.applied, path) !== undefined)?.s;
  return {
    sourceOf: (path) => find(path)?.path ?? "settings",
    rawOf: (path) => at(find(path)?.raw, path),
    secrets: loaded.secretValues,
  };
}

/** The settings providers with their keys. A provider that can't be used is skipped with a warning. */
export function settingsProviders(s: ZSettings, origins: SettingsOrigins): { providers: SettingsProvider[]; warnings: string[] } {
  const providers: SettingsProvider[] = [];
  const warnings: string[] = [];
  for (const [name, p] of Object.entries(s.providers ?? {})) {
    const file = (key: string) => origins.sourceOf(["providers", name, key]);
    if (p.api_key !== undefined && p.api_key !== "") {
      const raw = origins.rawOf(["providers", name, "api_key"]);
      if (typeof raw !== "string" || !PLACEHOLDERS_ONLY.test(raw)) {
        warnings.push(`${file("api_key")}: providers.${name}.api_key must come from {env:NAME} or {file:path}, not be written in the file.`);
        continue;
      }
    }
    const map = KINDS[p.kind];
    const baseUrl = p.base_url?.trim() || map.baseUrl;
    if (!baseUrl) {
      warnings.push(`${file("kind")}: providers.${name}.base_url is required for kind "${p.kind}"; the provider is skipped.`);
      continue;
    }
    const models: ModelInfo[] = p.models.map((m) =>
      typeof m === "string" ? { id: m, tools: true } : { id: m.id, ...(m.name ? { label: m.name } : {}), tools: m.tools ?? true, ...(m.vision ? { vision: true } : {}) },
    );
    const apiKey = p.api_key || undefined;
    const headers = p.headers && Object.keys(p.headers).length ? { ...p.headers } : undefined;
    providers.push({
      cfg: {
        id: `settings:${name}`,
        kind: map.kind,
        name: p.name?.trim() || name,
        baseUrl,
        hasApiKey: !!apiKey,
        enabled: true,
        models,
        ...(headers ? { headers } : {}),
        ...(map.flavor ? { flavor: map.flavor } : {}),
      },
      ...(apiKey ? { apiKey } : {}),
      fromSettings: true,
    });
  }
  // A provider name or file path can hold a secret's text too (an `{env:}` value reused as a name).
  return { providers, warnings: warnings.map((w) => maskSecrets(w, origins.secrets)) };
}
