// The desktop app's providers and settings, read-only. The terminal never writes anything the
// desktop owns (see the design: the desktop keeps providers in memory and writes whole rows), so
// this does not reuse src/stores/providers.ts `load()`, which reconciles keys, migrates headers
// and detects flavors (all writes). Keys and header values are never logged.

import { db, secrets } from "../../../src/engine/ipc";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { ProviderConfig, Settings } from "../../../src/engine/types";

export interface LoadedConfig {
  settings: Settings;
  providers: Array<{ cfg: ProviderConfig; apiKey?: string }>;
}

/** Credential Manager entry for a provider's API key (same as the desktop's `secretKeyFor`). */
export const providerKeySecret = (id: string) => `provider:${id}`;
/** Credential Manager entry for a provider's extra-header values (desktop `headersSecretKeyFor`). */
export const providerHeadersSecret = (id: string) => `provider-headers:${id}`;

const readSecret = (key: string) => secrets.get(key).catch(() => null);

/** The row's header names with their values from Credential Manager (rows keep names only). */
async function withHeaderValues(p: ProviderConfig): Promise<ProviderConfig> {
  const headers = p.headers ?? {};
  if (Object.keys(headers).length === 0) return p;
  // An older desktop version kept values in the row; use them as they are (no migration here).
  if (Object.values(headers).some((v) => v !== "")) return p;
  const raw = await readSecret(providerHeadersSecret(p.id));
  if (!raw) return p;
  try {
    const stored = JSON.parse(raw) as Record<string, string>;
    return { ...p, headers: { ...headers, ...stored } };
  } catch {
    return p;
  }
}

/**
 * Settings (defaults filled in) and the enabled providers with their keys and header values. Only
 * `get_settings`, `list_providers` and `get_secret` are called: no writes of any kind.
 */
export async function loadConfig(): Promise<LoadedConfig> {
  const [rawSettings, rows] = await Promise.all([db.getSettings(), db.listProviders()]);
  const settings = normalizeSettings(rawSettings);
  const providers = await Promise.all(
    rows
      .filter((p) => p.enabled)
      .map(async (row) => {
        // The key is looked up even when the row says there is none: the desktop repairs a stale
        // `hasApiKey` on its next start, and the terminal must not depend on that having happened.
        const [key, cfg] = await Promise.all([readSecret(providerKeySecret(row.id)), withHeaderValues(row)]);
        return key ? { cfg, apiKey: key } : { cfg };
      }),
  );
  return { settings, providers };
}
