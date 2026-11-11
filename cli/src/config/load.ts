// The desktop app's providers and settings, read-only. The terminal never writes anything the
// desktop owns (see the design: the desktop keeps providers in memory and writes whole rows), so
// this does not reuse src/stores/providers.ts `load()`, which reconciles keys, migrates headers
// and detects flavors (all writes). Keys and header values are never logged or put in warnings.
// The terminal settings files can hide desktop providers and add their own (settingsProviders.ts).

import { db, secrets } from "../../../src/engine/ipc";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { ProviderConfig, Settings } from "../../../src/engine/types";
import { maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { settingsProviders, type SettingsOrigins } from "./settingsProviders";

export interface LoadedConfig {
  settings: Settings;
  /** Desktop providers first (in their order), then the settings file's. */
  providers: Array<{ cfg: ProviderConfig; apiKey?: string; origin?: "desktop" | "settings" }>;
  /** The settings files' `model` (`<provider>/<model>`) and the file it came from. */
  settingsModel?: { name: string; source: string };
}

/** Credential Manager entry for a provider's API key (same as the desktop's `secretKeyFor`). */
export const providerKeySecret = (id: string) => `provider:${id}`;
/** Credential Manager entry for a provider's extra-header values (desktop `headersSecretKeyFor`). */
export const providerHeadersSecret = (id: string) => `provider-headers:${id}`;

const UNREAD = Symbol("unread");

/** The secret, null when there is none, UNREAD when Credential Manager could not be read. */
const readSecret = (key: string): Promise<string | null | typeof UNREAD> => secrets.get(key).catch(() => UNREAD);

/** The row's header names with their values from Credential Manager (rows keep names only). */
async function withHeaderValues(p: ProviderConfig, warn: (text: string) => void): Promise<ProviderConfig> {
  const headers = p.headers ?? {};
  if (Object.keys(headers).length === 0) return p;
  // An older desktop version kept values in the row; use them as they are (no migration here).
  if (Object.values(headers).some((v) => v !== "")) return p;
  const raw = await readSecret(providerHeadersSecret(p.id));
  if (raw === UNREAD) {
    warn(`Couldn't read the extra header values for ${p.name} from Credential Manager; they are left out.`);
    return p;
  }
  if (!raw) return p;
  try {
    const stored = JSON.parse(raw) as unknown;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("not an object");
    return { ...p, headers: { ...headers, ...(stored as Record<string, string>) } };
  } catch {
    warn(`The extra header values saved for ${p.name} are unreadable; they are left out.`);
    return p;
  }
}

/**
 * Settings (defaults filled in) and the enabled providers with their keys and header values. Only
 * `get_settings`, `list_providers` and `get_secret` are called: no writes of any kind. `warnings`
 * name the provider and which secret could not be used (never its content), for the UI to show.
 *
 * With the effective terminal settings (`zs`, from `effectiveSettings()`) and their `origins`:
 * desktop providers named in `disabled_providers` (name or id, any case) are left out (their keys
 * are never read) and the settings file's providers are added after the desktop's. Nothing else
 * drops a desktop provider or model.
 */
export async function loadConfig(zs?: ZSettings, origins?: SettingsOrigins): Promise<LoadedConfig & { warnings: string[] }> {
  const [rawSettings, rows] = await Promise.all([db.getSettings(), db.listProviders()]);
  const settings = normalizeSettings(rawSettings);
  const hidden = new Set((zs?.disabled_providers ?? []).map((x) => x.trim().toLowerCase()));
  const shown = (p: ProviderConfig) => !hidden.has(p.id.toLowerCase()) && !hidden.has(p.name.trim().toLowerCase());
  const loaded = await Promise.all(
    rows
      .filter((p) => p.enabled && shown(p))
      .map(async (row) => {
        const own: string[] = [];
        const warn = (text: string) => void own.push(text);
        // The key is looked up even when the row says there is none: the desktop repairs a stale
        // `hasApiKey` on its next start, and the terminal must not depend on that having happened.
        const [key, cfg] = await Promise.all([readSecret(providerKeySecret(row.id)), withHeaderValues(row, warn)]);
        if (key === UNREAD) warn(`Couldn't read the API key for ${row.name} from Credential Manager.`);
        const origin = "desktop" as const;
        return { entry: typeof key === "string" && key ? { cfg, apiKey: key, origin } : { cfg, origin }, own };
      }),
  );
  // In provider order.
  const providers: LoadedConfig["providers"] = loaded.map((l) => l.entry);
  const warnings = loaded.flatMap((l) => l.own);
  if (!zs) return { settings, providers, warnings };

  const from = origins ?? { sourceOf: () => "settings", rawOf: () => undefined, secrets: new Set<string>() };
  const extra = settingsProviders(zs, from);
  for (const p of extra.providers) providers.push({ cfg: p.cfg, ...(p.apiKey ? { apiKey: p.apiKey } : {}), origin: "settings" });
  warnings.push(...extra.warnings);
  const settingsModel = zs.model?.trim() ? { name: zs.model.trim(), source: from.sourceOf(["model"]) } : undefined;
  return { settings, providers, warnings: warnings.map((w) => maskSecrets(w, from.secrets)), ...(settingsModel ? { settingsModel } : {}) };
}
