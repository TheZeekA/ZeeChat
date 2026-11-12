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

const PLACEHOLDER = /\{(env|file|secret):([^{}]*)\}/g;
export const MAX_FILE_BYTES = 1024 * 1024;
/** A `{secret:}` variable name (stored as `zeechat-cli-mcp:<server>:<VAR>`, see mcp/secrets.ts). */
export const SECRET_VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A whole value that is exactly one `{secret:...}` placeholder (the only form that is resolved). */
export const WHOLE_SECRET = /^\{secret:([^{}]*)\}$/;
/** `{secret:` text anywhere, however it got there. */
const SECRET_TEXT = /\{secret:/i;

/** `mcp.servers.<name>.env.<KEY>`: the one place a `{secret:}` placeholder means anything. */
const isMcpEnvPath = (p: readonly (string | number)[]) => p.length === 5 && p[0] === "mcp" && p[1] === "servers" && p[3] === "env";

export interface SubstitutedPiece {
  /** Key path of the string the piece was substituted into (array indexes are numbers). */
  path: (string | number)[];
  value: string;
  /** "literal": the text of an MCP env value refused for mixing `{secret:}` with other text. */
  kind: "env" | "file" | "literal";
  /** For `{file:}`: the file read (resolved, real path). */
  file?: string;
}

export interface SubstituteOptions {
  /**
   * An untrusted project file (controller ruling R4): `{env:}` is not substituted and `{file:}`
   * only reads files inside this folder (after resolving links); anything else is "" plus a warning.
   */
  restrictTo?: string;
  /**
   * The user's own settings file: `{secret:VAR}` in `mcp.servers.<name>.env` is kept as written,
   * to be resolved from Credential Manager when that server starts. Anywhere else, or in a file
   * without this (a project file), it is "" plus a warning.
   */
  secretPlaceholders?: boolean;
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
      const key = dotted(p) ? `${dotted(p)}: ` : "";
      if (kind === "secret") {
        // A whole-value placeholder in mcp env never gets here (see `secretValue`).
        if (!opts.secretPlaceholders) warnOnce(`${key}${whole} is not allowed in a project settings file (left empty)`);
        else if (!isMcpEnvPath(p)) warnOnce(`${key}${whole} is only allowed in mcp.servers.<name>.env of your own settings file (left empty)`);
        else warnOnce(`${key}${whole} must be the whole value (left empty)`);
        return "";
      }
      if (kind === "env") {
        if (root !== undefined) {
          warnOnce(`${whole} is used only after you trust this folder`);
          return "";
        }
        const raw = env[ref.trim()] ?? "";
        // A missing variable is left empty, but said: an unset API key would otherwise fail silently.
        if (raw === "") warnOnce(`${key}${whole} is not set (left empty)`);
        if (raw !== "") pieces.push({ path: p, value: raw, kind: "env" });
        return raw;
      }
      const { text, file } = readFile(whole, ref, dotted(p));
      if (text !== "") pieces.push({ path: p, value: text, kind: "file", file });
      return text;
    });

  /**
   * An `mcp.servers.<name>.env` value. `{secret:VAR}` is kept (to be resolved at server start) only
   * when the value, as written in the user's own file, is exactly that one placeholder. Any other
   * value that holds `{secret:` text after substitution (a placeholder built from `{env:}`/`{file:}`
   * pieces, or mixed with other text) is emptied with a warning: nothing but the file itself may
   * name a stored secret.
   */
  const secretValue = (s: string, p: (string | number)[]): string => {
    const key = `${dotted(p)}: `;
    const exact = WHOLE_SECRET.exec(s);
    if (exact) {
      if (!opts.secretPlaceholders) warnOnce(`${key}${s} is not allowed in a project settings file (left empty)`);
      else if (!SECRET_VAR.test(exact[1])) warnOnce(`${key}${s} has an invalid secret name (left empty)`);
      else return s;
      return "";
    }
    const out = str(s, p);
    const mixed = s.replace(PLACEHOLDER, (whole, kind: string) => (kind === "secret" ? "" : whole)) !== s;
    if (mixed || SECRET_TEXT.test(out)) {
      if (!mixed) warnOnce(`${key}a {secret:} placeholder works only as the whole value, written in the file (left empty)`);
      // The refused value's other text is still masked: it sat next to a secret.
      // (Token-sized words only, so a "Bearer" next to it doesn't mask every "Bearer" on screen.)
      for (const word of new Set(out.split(/\s+/))) if (word.length >= 8 && !SECRET_TEXT.test(word)) pieces.push({ path: p, value: word, kind: "literal" });
      return "";
    }
    return out;
  };

  const walk = (v: unknown, p: (string | number)[]): unknown => {
    if (typeof v === "string") return isMcpEnvPath(p) ? secretValue(v, p) : str(v, p);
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
