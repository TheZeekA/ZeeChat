// `{env:NAME}` and `{file:path}` inside string values (spec "Variable substitution").
// `{file:}` paths are relative to the settings file's folder, absolute, or `~\...`; the contents
// have trailing newlines trimmed. A missing variable is empty; a missing file is empty plus a warning.
// Warnings name the placeholder and key, never the value.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLACEHOLDER = /\{(env|file):([^{}]*)\}/g;

function resolveFile(ref: string, baseDir: string): string {
  const p = ref.trim();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(baseDir, p);
}

export function substitute(value: unknown, baseDir: string, env: NodeJS.ProcessEnv): { value: unknown; warnings: string[] } {
  const warnings: string[] = [];

  const str = (s: string, key: string): string =>
    s.replace(PLACEHOLDER, (whole, kind: string, ref: string) => {
      if (kind === "env") return env[ref.trim()] ?? "";
      try {
        return fs.readFileSync(resolveFile(ref, baseDir), "utf8").replace(/(\r?\n)+$/, "");
      } catch {
        warnings.push(`${key ? `${key}: ` : ""}${whole} not found`);
        return "";
      }
    });

  const walk = (v: unknown, key: string): unknown => {
    if (typeof v === "string") return str(v, key);
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${key}[${i}]`));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, key ? `${key}.${k}` : k);
      return out;
    }
    return v;
  };

  return { value: walk(value, ""), warnings };
}
