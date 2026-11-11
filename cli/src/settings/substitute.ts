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
  kind: "env" | "file";
  /** For `{file:}`: the file read (resolved, real path). */
  file?: string;
}

export interface SubstituteOptions {
  /**
   * An untrusted project file (controller ruling R4): `{env:}` is not substituted and `{file:}`
   * only reads files inside this folder (after resolving links); anything else is "" plus a warning.
   */
  restrictTo?: string;
}

const realOr = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** Whether `file` (already real) is `dir` or inside it, case-insensitively (Windows). */
export function isInside(dir: string, file: string): boolean {
  const rel = path.relative(dir.toLowerCase(), file.toLowerCase());
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveFile(ref: string, baseDir: string): string {
  const p = ref.trim();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(baseDir, p);
}

/**
 * The real path of a `{file:}` reference when it is inside `folder`, else undefined. The check is
 * lexical first (no file system call): a UNC or device path (`\\server\…`, `\\?\…`, `\\.\…`), another
 * drive or anything outside the folder is refused before anything is touched, so an untrusted
 * project cannot make Windows contact a network share. Only a path that passes is resolved through
 * links (real path) and checked again.
 */
export function fileRefInside(ref: string, baseDir: string, folder: string): string | undefined {
  const lexical = resolveFile(ref, baseDir);
  const root = path.resolve(folder);
  const unc = (p: string) => p.startsWith("\\\\") || p.startsWith("//");
  if (unc(ref.trim()) || (unc(lexical) && !unc(root))) return undefined;
  if (!isInside(root, lexical)) return undefined;
  const real = realOr(lexical);
  return isInside(realOr(root), real) ? real : undefined;
}

const dotted = (p: (string | number)[]) =>
  p.reduce<string>((acc, seg) => (typeof seg === "number" ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), "");

export function substitute(
  value: unknown,
  baseDir: string,
  env: NodeJS.ProcessEnv,
  opts: SubstituteOptions = {},
): { value: unknown; warnings: string[]; pieces: SubstitutedPiece[] } {
  const warnings: string[] = [];
  const pieces: SubstitutedPiece[] = [];
  const root = opts.restrictTo;
  const warnOnce = (w: string) => {
    if (!warnings.includes(w)) warnings.push(w);
  };

  const readFile = (whole: string, ref: string, key: string): { text: string; file?: string } => {
    const prefix = key ? `${key}: ` : "";
    let file = resolveFile(ref, baseDir);
    if (root !== undefined) {
      const inside = fileRefInside(ref, baseDir, root);
      if (inside === undefined) {
        warnOnce(`${whole} is outside this folder and is used only after you trust it`);
        return { text: "" };
      }
      file = inside;
    }
    return { text: readChecked(whole, file, prefix), file };
  };

  const readChecked = (whole: string, file: string, prefix: string): string => {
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
      if (kind === "env") {
        if (root !== undefined) {
          warnOnce(`${whole} is used only after you trust this folder`);
          return "";
        }
        const v = env[ref.trim()] ?? "";
        if (v !== "") pieces.push({ path: p, value: v, kind: "env" });
        // A missing variable is left empty, but said: an unset API key would otherwise fail silently.
        else warnOnce(`${dotted(p) ? `${dotted(p)}: ` : ""}${whole} is not set (left empty)`);
        return v;
      }
      const { text, file } = readFile(whole, ref, dotted(p));
      if (text !== "") pieces.push({ path: p, value: text, kind: "file", file });
      return text;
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
