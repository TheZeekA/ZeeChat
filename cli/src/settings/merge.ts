// Layering settings (lowest first): objects deep-merge, arrays and scalars replace.
// `permissions` is never merged: deny/ask/allow are evaluated across every source (spec
// "Permissions"), so callers read each source's own `permissions` instead.

import type { ZSettings } from "./schema";

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function mergeValue(a: unknown, b: unknown): unknown {
  if (b === undefined) return a;
  if (isPlainObject(a) && isPlainObject(b)) {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = mergeValue(a[k], v);
    return out;
  }
  if (isPlainObject(b)) return mergeValue({}, b);
  return Array.isArray(b) ? [...b] : b;
}

export function mergeSettings(layers: ZSettings[]): ZSettings {
  let out: Record<string, unknown> = {};
  for (const layer of layers) {
    const rest: Record<string, unknown> = { ...layer };
    delete rest.permissions;
    out = mergeValue(out, rest) as Record<string, unknown>;
  }
  return out as ZSettings;
}
