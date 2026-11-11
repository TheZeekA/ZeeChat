// `{env:NAME}` and `{file:path}` inside string values (spec "Variable substitution").
// `{file:}` paths are relative to the settings file's folder, absolute, or `~\...`; the contents
// have trailing newlines trimmed. A missing variable is empty; a missing file, a folder, or a file
// over 1 MB is empty plus a warning. Warnings name the placeholder and key, never the value.
//
// Every substituted piece is reported with its key path (`pieces`), so the loader can mask the
// piece itself as a secret, not just the whole field it ended up in.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLACEHOLDER = /\{(env|file):([^{}]*)\}/g;
export const MAX_FILE_BYTES = 1024 * 1024;

export interface SubstitutedPiece {
  /** Key path of the string the piece was substituted into (array indexes are numbers). */
  path: (string | number)[];
  value: string;
}

function resolveFile(ref: string, baseDir: string): string {
  const p = ref.trim();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(baseDir, p);
}

const dotted = (p: (string | number)[]) =>
  p.reduce<string>((acc, seg) => (typeof seg === "number" ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), "");

export function substitute(
  value: unknown,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): { value: unknown; warnings: string[]; pieces: SubstitutedPiece[] } {
  const warnings: string[] = [];
  const pieces: SubstitutedPiece[] = [];

  const readFile = (whole: string, ref: string, key: string): string => {
    const prefix = key ? `${key}: ` : "";
    const file = resolveFile(ref, baseDir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      warnings.push(`${prefix}${whole} not found`);
      return "";
    }
    if (stat.isDirectory()) {
      warnings.push(`${prefix}${whole} is a folder`);
      return "";
    }
    if (stat.size > MAX_FILE_BYTES) {
      warnings.push(`${prefix}${whole} is larger than 1 MB`);
      return "";
    }
    try {
      return fs.readFileSync(file, "utf8").replace(/(\r?\n)+$/, "");
    } catch {
      warnings.push(`${prefix}${whole} could not be read`);
      return "";
    }
  };

  const str = (s: string, p: (string | number)[]): string =>
    s.replace(PLACEHOLDER, (whole, kind: string, ref: string) => {
      const v = kind === "env" ? (env[ref.trim()] ?? "") : readFile(whole, ref, dotted(p));
      if (v !== "") pieces.push({ path: p, value: v });
      return v;
    });

  const walk = (v: unknown, p: (string | number)[]): unknown => {
    if (typeof v === "string") return str(v, p);
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...p, i]));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, [...p, k]);
      return out;
    }
    return v;
  };

  return { value: walk(value, []), warnings, pieces };
}
