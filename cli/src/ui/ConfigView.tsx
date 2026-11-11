// `/config`: the settings in effect (built-in defaults, your file, the project's, the command line),
// as indented JSON, each top-level key headed by the file(s) it comes from. Secrets never show:
// every `api_key`, `headers` and `env` value is `••••` whatever it is, and every known secret value
// is masked wherever else it appears (a provider name, a URL). Up/Down/PgUp/PgDn scroll; `e` opens
// your settings file, `p` the project's (creating a starter file when there is none), `r` reloads
// the settings; Esc closes.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { SettingsSource } from "../settings/load";
import { MASK, maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { safeSettings } from "../trust/risky";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Keys whose values are secrets by where they are: `api_key`, and every value in `headers`/`env`. */
const SECRET_KEY = "api_key";
const SECRET_MAPS = new Set(["headers", "env"]);

/** A copy with secret fields as `••••` and known secret values masked in every string and key. */
function masked(v: unknown, secrets: Set<string>, key?: string, inSecretMap = false): unknown {
  if (typeof v === "string") return key === SECRET_KEY || inSecretMap ? MASK : maskSecrets(v, secrets);
  // An array keeps where it is: inside `env`/`headers` (or as an `api_key`), every item is a secret.
  if (Array.isArray(v)) return v.map((x) => masked(x, secrets, key, inSecretMap || key === SECRET_KEY));
  if (isPlainObject(v)) {
    const secretMap = key !== undefined && SECRET_MAPS.has(key);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskSecrets(k, secrets), secretMap ? (isPlainObject(x) || Array.isArray(x) ? masked(x, secrets, k, true) : MASK) : masked(x, secrets, k, inSecretMap)]));
  }
  if (key === SECRET_KEY || inSecretMap) return MASK;
  return v;
}

const present = (v: unknown) => v !== undefined && !(isPlainObject(v) && Object.keys(v).length === 0);
const label = (s: SettingsSource) => `${s.scope}: ${s.path}`;

/** Keys every file contributes to on its own (rules are evaluated across files, instructions all load). */
const PER_FILE = ["permissions", "instructions"] as const;

/**
 * The merged settings as lines: each top-level key as `"key": <JSON>`, headed by a `// <scope>:
 * <file>` comment line per file it comes from (every file for a merged object, the last one for
 * anything else; `built-in default` for none), then each file's own `permissions` and
 * `instructions` (every file's apply, so they are listed per file, not merged). An untrusted
 * project counts only for what it applies (its safe settings).
 */
export function renderConfig(settings: ZSettings, sources: SettingsSource[], secrets: Set<string>): Line[] {
  const applied = sources.map((s) => ({ src: s, settings: (s.trusted ? s.settings : safeSettings(s.settings)) as Record<string, unknown> }));
  const entries: Array<{ head: string; key: string; value: unknown }> = [];
  for (const [key, value] of Object.entries(settings as Record<string, unknown>)) {
    if (key === "$schema" || (PER_FILE as readonly string[]).includes(key) || value === undefined) continue;
    let from = applied.filter((a) => present(a.settings[key])).map((a) => label(a.src));
    // Only objects merge; a scalar or an array comes from the last file that sets it.
    if (!isPlainObject(value)) from = from.slice(-1);
    // One file per line, so a long path never hides the file after it.
    entries.push({ head: from.length ? from.join("\n") : "built-in default", key, value });
  }
  for (const key of PER_FILE) {
    for (const a of applied) {
      if (present(a.settings[key])) entries.push({ head: label(a.src), key, value: a.settings[key] });
    }
  }
  const out: Line[] = [];
  let last: string | undefined;
  entries.forEach((e, i) => {
    const head = e.head.split("\n").map((h) => maskSecrets(clean(h), secrets));
    if (head.join("\n") !== last) for (const h of head) out.push([seg(`// ${h}`, { dim: true })]);
    last = head.join("\n");
    const json = JSON.stringify(masked(e.value, secrets, e.key), null, 2).split("\n");
    json[0] = `${JSON.stringify(maskSecrets(e.key, secrets))}: ${json[0]}`;
    if (i < entries.length - 1) json[json.length - 1] += ",";
    for (const l of json) out.push([seg(clean(l))]);
  });
  if (out.length === 0) out.push([seg("// no settings", { dim: true })]);
  return out;
}

export type ConfigAction = "global" | "project" | "reload";

export interface ConfigViewProps {
  lines: Line[];
  width: number;
  maxRows?: number;
  /** `e`, `p`, `r`: what happened, shown under the view. */
  onAction(a: ConfigAction): Promise<string | undefined> | string | undefined;
  onClose(): void;
  onRows?(rows: number): void;
  /** Keys go to it (default true): off while the trust screen is over it. */
  active?: boolean;
}

const ACTION_KEYS: Record<string, ConfigAction> = { e: "global", p: "project", r: "reload" };

export function ConfigView({ lines, width, maxRows = 12, onAction, onClose, onRows, active = true }: ConfigViewProps) {
  const g = useGlyphs();
  const [top, setTop] = useState(0);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const bottom = Math.max(0, lines.length - maxRows);
  const at = Math.min(top, bottom);

  useKeys((k, { alone }) => {
    if (k.kind === "escape") onClose();
    else if (k.kind === "up") setTop(Math.max(0, at - 1));
    else if (k.kind === "down") setTop(Math.min(bottom, at + 1));
    else if (k.kind === "pageup") setTop(Math.max(0, at - maxRows));
    else if (k.kind === "pagedown") setTop(Math.min(bottom, at + maxRows));
    else if (k.kind === "text" && alone && !k.paste && !running) {
      const a = ACTION_KEYS[k.text.toLowerCase()];
      if (!a) return;
      setRunning(true);
      setMessage(a === "reload" ? "Reloading the settings…" : undefined);
      void Promise.resolve()
        .then(() => onAction(a))
        .then(
          (m) => setMessage(m),
          (e: unknown) => setMessage(`Failed: ${e instanceof Error ? e.message : String(e)}`),
        )
        .finally(() => setRunning(false));
    }
  }, active);

  const shown: Line[] = [
    [seg("Settings", { bold: true }), seg("  e edit global · p edit project · r reload · Esc close", { dim: true })],
    ...lines.slice(at, at + maxRows).map((l) => [seg("  "), ...l.map((s) => ({ ...s, text: truncate(s.text, Math.max(10, width - 2), g.ellipsis) }))]),
    ...(lines.length > maxRows ? [[seg(`  ${at + 1}-${Math.min(lines.length, at + maxRows)} of ${lines.length} · Up/Down/PgUp/PgDn scroll`, { dim: true })]] : []),
    ...(message ? [[seg(truncate(clean(message), Math.max(10, width), g.ellipsis), { dim: true })]] : []),
  ];

  useEffect(() => {
    onRows?.(shown.length);
  }, [shown.length, onRows]);

  return (
    <Box flexDirection="column" width={width}>
      {shown.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
