// Loading the settings files (spec "The settings file"): built-in defaults, then the global file
// (`<data dir>\cli\zeechat-terminal-settings.json`), then the project file (or `--config`), then flags.
//
// Each file is parsed as JSONC, substituted (`{env:}`/`{file:}` relative to that file), then
// validated one top-level key at a time so a bad section is dropped with a warning and the rest
// is kept. A file with a syntax error is skipped whole with a `file:line:col` warning. Nothing
// here throws for a bad file: the app always starts.

//
// An untrusted project file (controller ruling R4) is substituted with `{env:}` left out and
// `{file:}` limited to files inside the project folder, so nothing outside the repository is read
// before the user trusts it. There is no merged result here: trust/apply.ts `effectiveSettings()`
// merges, keeping an untrusted project to its safe settings.

import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { findNodeAtLocation, parse, parseTree, printParseErrorCode, type ParseError } from "jsonc-parser";
import type { z } from "zod";
import { findProjectSettings, globalSettingsPath, projectFolder } from "./discover";
import { maskSecrets } from "./mask";
import { ENTRY_SCHEMAS, MAX_SHELL_TIMEOUT_MS, MCP_SERVER_SCHEMA, PERMISSION_TOOLS, Settings, SettingsShape, type ZSettings } from "./schema";
import { isInside, substitute, WHOLE_SECRET, type SubstitutedPiece } from "./substitute";

export interface SettingsSource {
  scope: "global" | "project" | "flag";
  path: string;
  /** The file as written (parsed, before substitution): Task 4 checks api keys for `{env:}`/`{file:}` here. */
  raw: unknown;
  /** This source's validated settings on their own (substituted, durations in ms), including `permissions`. */
  settings: ZSettings;
  /**
   * Whether this source applies whole (its allow rules count): the global file and flags always;
   * the project file only when loaded with `trustProject`.
   */
  trusted: boolean;
  /**
   * `{file:}` pieces read from inside the project folder: JSON key path → sha256 of the content
   * (never the content itself), so trust notices when such a file changes.
   */
  fileDigests: Record<string, string>;
}

export interface LoadOptions {
  folder: string;
  dataDir: string;
  /** `--config <path>`: replaces the project file. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Command-line flags (`--model`, `--agent`, `--theme`): the highest layer. */
  flags?: Pick<ZSettings, "model" | "default_agent" | "theme">;
  /** The project folder is trusted: substitute its file fully (R4). Default: not trusted. */
  trustProject?: boolean;
}

export interface LoadedSettings {
  /** Every source, lowest first. Merge with `effectiveSettings()` (trust/apply.ts), never by hand. */
  sources: SettingsSource[];
  warnings: string[];
  /**
   * To be masked on screen: every resolved string in an `api_key`, `headers.*` or `env.*` field, and
   * every `{env:}`/`{file:}` value (≥ 4 characters) substituted into any field (R20).
   */
  secretValues: Set<string>;
  /** Settings files that exist but were skipped whole (syntax error, unreadable, not an object). */
  unreadable: string[];
}

/** Top-level keys whose strings are not substituted yet: nothing reads them until a later phase. */
export const NOT_YET_SUBSTITUTED: ReadonlySet<string> = new Set(["lsp", "formatter", "plugins"]);

type Issue = z.core.$ZodIssue;
type AnySchema = z.core.$ZodType;

const realOr = (p: string) => {
  try {
    return fsSync.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// --- error text -------------------------------------------------------------------------------

/** jsonc-parser error names (from `printParseErrorCode`) → short text. */
const PARSE_ERRORS: Record<string, string> = {
  InvalidSymbol: "invalid symbol",
  InvalidNumberFormat: "invalid number",
  PropertyNameExpected: "expected a property name",
  ValueExpected: "expected a value",
  ColonExpected: "expected colon",
  CommaExpected: "expected comma",
  CloseBraceExpected: "expected }",
  CloseBracketExpected: "expected ]",
  EndOfFileExpected: "expected end of file",
  InvalidCommentToken: "invalid comment",
  UnexpectedEndOfComment: "unterminated comment",
  UnexpectedEndOfString: "unterminated string",
  UnexpectedEndOfNumber: "unterminated number",
  InvalidUnicode: "invalid unicode escape",
  InvalidEscapeCharacter: "invalid escape character",
  InvalidCharacter: "invalid character",
};

function lineCol(text: string, offset: number): { line: number; col: number } {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const col = offset - (before.lastIndexOf("\n") + 1) + 1;
  return { line, col };
}

/** A settings file's text, to show the offending line under a warning. */
type Located = { text: string; tree?: ReturnType<typeof parseTree> };

const SECRET_WORDS = String.raw`(?:key|token|secret|pass(?:word|wd)?|authorization|bearer|cookie|credential|auth|dsn|conn|(?<![a-z])pat(?![a-z]))`;
const SECRET_NAME = new RegExp(SECRET_WORDS, "i");
/** Whether a name (an env variable, a key) sounds like it holds a secret: the same words the masking uses. */
export const secretSoundingName = (name: string): boolean => SECRET_NAME.test(name);
const SECRET_KEY = new RegExp(String.raw`("[^"]*${SECRET_WORDS}[^"]*"\s*:\s*)(?:"(?:[^"\\]|\\.)*"?|[^\s,}\]]+)`, "gi");
const SECRET_FLAG_NEXT = new RegExp(String.raw`("--?[\w-]*${SECRET_WORDS}[\w-]*"\s*,\s*)"(?:[^"\\]|\\.)*"?`, "gi");
const SECRET_FLAG = new RegExp(String.raw`(--?[\w-]*${SECRET_WORDS}[\w-]*[=\s:]+)[^\s",]+`, "gi");

/**
 * A line of a file that did not parse, for showing: control and invisible characters cleaned, then
 * anything that looks like a secret hidden (this file never reaches the loader's secret collection,
 * so this is the only defence): values of secret-sounding keys and flags, URL credentials, bearer
 * tokens, well-known token prefixes, and long mixed letter/digit runs.
 */
function redactLine(raw: string): string {
  return raw
    .slice(0, 1000)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(SECRET_KEY, "$1****")
    .replace(SECRET_FLAG_NEXT, '$1"****"')
    .replace(SECRET_FLAG, "$1****")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@"]*@/gi, "$1****@")
    .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer ****")
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox[abprs]-|AIza)[A-Za-z0-9_\-+/=.]*|\bAKIA[0-9A-Z]{12,}/g, "****")
    .replace(/[A-Za-z0-9_\-+/=.]{20,}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? "****" : m))
    .trimEnd();
}

/** `  6 | <the line, trimmed to 120 chars>` for 1-based `line`, redacted (see redactLine). */
function lineExcerpt(text: string, line: number): string | undefined {
  const raw = text.split("\n")[line - 1];
  if (raw === undefined) return undefined;
  let t = redactLine(raw);
  if (t.length > 120) t = `${t.slice(0, 119)}…`;
  return `${String(line).padStart(3, " ")} | ${t}`;
}

/** The line of the value at `path` (or of its nearest existing parent), as an excerpt. */
function lineForPath(src: Located | undefined, path: readonly PropertyKey[]): string | undefined {
  if (!src) return undefined;
  src.tree ??= parseTree(src.text, [], { allowTrailingComma: true, disallowComments: false });
  if (!src.tree) return undefined;
  const segs = path.filter((p): p is string | number => typeof p !== "symbol");
  for (let n = segs.length; n >= 1; n--) {
    const node = findNodeAtLocation(src.tree, segs.slice(0, n));
    if (node) return lineExcerpt(src.text, lineCol(src.text, node.offset).line);
  }
  return undefined;
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

/** The object keys the schema allows at `path` (named entries of records pass through). */
function knownKeysAt(path: readonly PropertyKey[]): string[] {
  let s: AnySchema | undefined = Settings;
  const unwrap = (x: AnySchema | undefined): AnySchema | undefined => {
    for (let i = 0; x && i < 10; i++) {
      const def = x._zod.def as unknown as Record<string, unknown> & { type: string };
      if (def.type === "optional" || def.type === "nullable" || def.type === "default") x = def.innerType as AnySchema;
      else if (def.type === "pipe") x = def.in as AnySchema;
      else if (def.type === "union") {
        const obj = (def.options as AnySchema[]).find((o) => (o._zod.def as { type: string }).type === "object");
        if (!obj) return x;
        x = obj;
      } else return x;
    }
    return x;
  };
  for (const seg of path) {
    s = unwrap(s);
    if (!s) return [];
    const def = s._zod.def as unknown as Record<string, unknown> & { type: string };
    if (def.type === "object") s = (def.shape as Record<string, AnySchema>)[String(seg)];
    else if (def.type === "record") s = def.valueType as AnySchema;
    else if (def.type === "array") s = def.element as AnySchema;
    else return [];
  }
  s = unwrap(s);
  const def = s?._zod.def as (Record<string, unknown> & { type: string }) | undefined;
  return def?.type === "object" ? Object.keys(def.shape as object) : [];
}

const dotted = (path: readonly PropertyKey[]) =>
  path.reduce<string>((acc, seg) => (typeof seg === "number" ? `${acc}[${seg}]` : acc ? `${acc}.${String(seg)}` : String(seg)), "");

function issueText(issue: Issue): string {
  switch (issue.code) {
    case "invalid_type":
      return `expected ${issue.expected}`;
    case "invalid_value":
      return `must be one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "too_small":
      if (issue.origin === "array") return `needs at least ${String(issue.minimum)} item(s)`;
      return issue.inclusive === false ? `must be more than ${String(issue.minimum)}` : `must be at least ${String(issue.minimum)}`;
    case "too_big":
      return issue.origin === "array" ? `allows at most ${String(issue.maximum)} item(s)` : `must be at most ${String(issue.maximum)}`;
    case "invalid_format":
      return issue.message.startsWith("Invalid") ? `has the wrong format` : issue.message;
    case "invalid_union":
      return "has an invalid value";
    default:
      return "has an invalid value";
  }
}

/**
 * One line for one zod issue, with the full key path. Unknown keys get a did-you-mean (Levenshtein
 * ≤ 2 against the keys allowed at that level). Never includes the value from the file.
 */
export function describeError(file: string, issue: Issue, ignored?: string): string {
  const where = dotted(issue.path);
  if (issue.code === "unrecognized_keys") {
    const known = knownKeysAt(issue.path);
    return issue.keys
      .map((key) => {
        const full = where ? `${where}.${key}` : key;
        let best: string | undefined;
        let bestD = 3;
        for (const k of known) {
          const d = levenshtein(key.toLowerCase(), k.toLowerCase());
          if (d < bestD) [best, bestD] = [k, d];
        }
        const hint = best === undefined ? "" : ` Did you mean "${where ? `${where}.${best}` : best}"?`;
        return `${file}: "${full}" is not a setting.${hint}`;
      })
      .join("\n");
  }
  const what = ignored ?? (issue.path.length > 0 ? String(issue.path[0]) : undefined);
  const section = what ? `; "${what}" ignored.` : ".";
  return `${file}: ${where ? `${where}: ` : ""}${issueText(issue)}${section}`;
}

// --- validation ---------------------------------------------------------------------------------

function withoutKeys(value: unknown, path: readonly PropertyKey[], keys: string[]): unknown {
  if (path.length === 0) {
    if (!isPlainObject(value)) return value;
    const out = { ...value };
    for (const k of keys) delete out[k];
    return out;
  }
  const [head, ...rest] = path;
  if (Array.isArray(value) && typeof head === "number") return value.map((v, i) => (i === head ? withoutKeys(v, rest, keys) : v));
  if (isPlainObject(value)) return { ...value, [String(head)]: withoutKeys(value[String(head)], rest, keys) };
  return value;
}

type Parsed = { ok: true; data: unknown } | { ok: false };

/**
 * Validates `value` (found at `at`) against `schema`. Unknown keys are dropped with a did-you-mean
 * and the rest kept; any other error drops the whole value with one warning naming `at`.
 */
function validateValue(file: string, schema: AnySchema, value: unknown, at: (string | number)[], warnings: string[], src?: Located): Parsed {
  const withLine = (msg: string, path: readonly PropertyKey[]) => {
    const l = lineForPath(src, path);
    return l ? `${msg}\n${l}` : msg;
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = (schema as z.ZodType).safeParse(value);
    if (r.success) return { ok: true, data: r.data };
    const issues = r.error.issues.map((i) => ({ ...i, path: [...at, ...i.path] }) as Issue);
    const unknown = issues.filter((i): i is Extract<Issue, { code: "unrecognized_keys" }> => i.code === "unrecognized_keys");
    for (const i of unknown) warnings.push(describeError(file, i));
    const other = issues.find((i) => i.code !== "unrecognized_keys");
    if (other) {
      warnings.push(withLine(describeError(file, other, dotted(at)), other.path));
      return { ok: false };
    }
    for (const i of unknown) value = withoutKeys(value, i.path.slice(at.length), i.keys);
  }
  return { ok: false };
}

/** A record of named entries, one entry at a time: a bad entry is dropped, the others kept. */
function validateEntries(file: string, entry: AnySchema, obj: Record<string, unknown>, at: string[], warnings: string[], src?: Located): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(obj)) {
    const r = validateValue(file, entry, v, [...at, name], warnings, src);
    if (r.ok) out[name] = r.data;
  }
  return out;
}

/** Names people write for a permission tool, from other tools or by habit. */
const TOOL_ALIASES: Record<string, string> = {
  bash: "shell",
  sh: "shell",
  zsh: "shell",
  powershell: "shell",
  pwsh: "shell",
  cmd: "shell",
  terminal: "shell",
  command: "shell",
  commands: "shell",
  run: "shell",
  exec: "shell",
  multiedit: "edit",
  edit_file: "edit",
  write_file: "write",
  read_file: "read",
  view: "read",
  fetch: "fetch_url",
  webfetch: "fetch_url",
  web_fetch: "fetch_url",
  url: "fetch_url",
  websearch: "web_search",
  search: "web_search",
};

/**
 * `permissions` keys matched to the tools case-insensitively (`"Edit"` is `edit`). Any other key
 * would be ignored without a word, so a typo never quietly drops a deny rule: it is warned about
 * with a did-you-mean, and dropped. Two keys for one tool keep the first, with a warning.
 */
export function permissionTools(file: string, perms: Record<string, unknown>, at: string, warnings: string[]): Record<string, unknown> {
  const tools: readonly string[] = PERMISSION_TOOLS;
  const out: Record<string, unknown> = {};
  const from: Record<string, string> = {};
  for (const [key, value] of Object.entries(perms)) {
    const lower = key.toLowerCase();
    if (!tools.includes(lower)) {
      let best = TOOL_ALIASES[lower];
      if (!best) {
        let bestD = 3;
        for (const t of tools) {
          const d = levenshtein(lower, t);
          if (d < bestD) [best, bestD] = [t, d];
        }
      }
      const hint = best ? ` Did you mean "${best}"?` : "";
      warnings.push(`${file}: ${at}: "${key}" is not a tool (${tools.join(", ")}); its rules are ignored.${hint}`);
      continue;
    }
    if (Object.hasOwn(out, lower)) {
      warnings.push(`${file}: ${at}: "${key}" and "${from[lower]}" are the same tool; "${key}" is ignored.`);
      continue;
    }
    out[lower] = value;
    from[lower] = key;
  }
  return out;
}

/** Validates each top-level key on its own (and each entry of a named record on its own). */
function validate(file: string, obj: Record<string, unknown>, warnings: string[], src?: Located): ZSettings {
  const out: Record<string, unknown> = {};
  const shape = SettingsShape as Record<string, AnySchema>;
  const entrySchemas = ENTRY_SCHEMAS as Record<string, AnySchema>;
  for (const [key, value] of Object.entries(obj)) {
    const schema = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (!schema) {
      warnings.push(describeError(file, { code: "unrecognized_keys", keys: [key], path: [], message: "", input: obj } as Issue));
      continue;
    }
    if (Object.hasOwn(entrySchemas, key) && isPlainObject(value)) {
      out[key] = validateEntries(file, entrySchemas[key], value, [key], warnings, src);
      continue;
    }
    if (key === "mcp" && isPlainObject(value) && isPlainObject(value.servers)) {
      const servers = validateEntries(file, MCP_SERVER_SCHEMA, value.servers, ["mcp", "servers"], warnings, src);
      const rest = { ...value };
      delete rest.servers;
      const r = validateValue(file, schema, rest, [key], warnings, src);
      if (r.ok) out[key] = { ...(r.data as object), servers };
      continue;
    }
    const r = validateValue(file, schema, value, [key], warnings, src);
    if (r.ok && r.data !== undefined) out[key] = r.data;
  }
  if (isPlainObject(out.permissions)) out.permissions = permissionTools(file, out.permissions, "permissions", warnings);
  if (isPlainObject(out.agents)) {
    for (const [name, a] of Object.entries(out.agents)) {
      if (isPlainObject(a) && isPlainObject(a.permissions)) a.permissions = permissionTools(file, a.permissions, `agents.${name}.permissions`, warnings);
    }
  }
  const shell = out.shell as { timeout?: number } | undefined;
  if (shell?.timeout !== undefined && shell.timeout > MAX_SHELL_TIMEOUT_MS) {
    warnings.push(`${file}: shell.timeout is more than 10m; using 10m.`);
    shell.timeout = MAX_SHELL_TIMEOUT_MS;
  }
  return out as ZSettings;
}

// --- secrets ------------------------------------------------------------------------------------

function collectSecrets(obj: Record<string, unknown>, into: Set<string>): void {
  const addAll = (m: unknown) => {
    if (!isPlainObject(m)) return;
    for (const v of Object.values(m)) if (typeof v === "string" && v !== "") into.add(v);
  };
  const entries = (m: unknown) => (isPlainObject(m) ? Object.values(m) : []);
  for (const p of entries(obj.providers)) {
    if (!isPlainObject(p)) continue;
    if (typeof p.api_key === "string" && p.api_key !== "") into.add(p.api_key);
    addAll(p.headers);
  }
  if (isPlainObject(obj.shell)) addAll(obj.shell.env);
  if (isPlainObject(obj.skills) && typeof obj.skills.github_token === "string" && obj.skills.github_token !== "") into.add(obj.skills.github_token);
  // A `{secret:}` placeholder is a name, not a value: its stored value is added when the server starts.
  if (isPlainObject(obj.mcp))
    for (const s of entries(obj.mcp.servers))
      if (isPlainObject(s) && isPlainObject(s.env)) addAll(Object.fromEntries(Object.entries(s.env).filter(([, v]) => typeof v !== "string" || !WHOLE_SECRET.test(v))));
}

/** `providers.*.api_key`, `providers.*.headers.*`, `shell.env.*`, `mcp.servers.*.env.*`. */
export function isSecretPath(p: readonly (string | number)[]): boolean {
  if (p[0] === "providers") return (p.length === 3 && p[2] === "api_key") || (p.length === 4 && p[2] === "headers");
  if (p[0] === "shell") return p.length === 3 && p[1] === "env";
  if (p[0] === "skills") return p.length === 2 && p[1] === "github_token";
  if (p[0] === "mcp") return p.length === 5 && p[1] === "servers" && p[3] === "env";
  return false;
}

/**
 * Every piece substituted anywhere (≥ 4 characters) is a secret (ruling R20): `{env:}`/`{file:}` is
 * how a token gets into a file, whatever the field (`--token {env:GH_TOKEN}` in an MCP command, a
 * key in a base URL's query), and an error may echo just the token.
 */
function collectSecretPieces(pieces: SubstitutedPiece[], into: Set<string>): void {
  for (const piece of pieces) if (piece.value.length >= 4 && !isAgentText(piece)) into.add(piece.value);
}

/**
 * A `{file:}` read into an agent's `prompt` or `description` is that agent's text (a prompt file is
 * the usual way to write one), not a token: masking it would blank every echo of the prompt. Its
 * `{env:}` pieces stay secrets.
 */
function isAgentText(piece: SubstitutedPiece): boolean {
  const p = piece.path;
  return piece.kind === "file" && p.length === 3 && p[0] === "agents" && (p[2] === "prompt" || p[2] === "description");
}

/** `skills.github_token` as the file writes it: only a whole `{env:NAME}` (spec call 12). */
const ENV_ONLY = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * `skills` without a `github_token` that isn't exactly `{env:NAME}`: a token written into the file
 * (or read from a `{file:}`) is ignored with a warning, and still masked in case it is echoed.
 * `ownFile` false (a project file, trusted or not): the token is never read from it at all, so a
 * project can't pick which of the user's variables is sent to GitHub.
 */
function onlyEnvToken(file: string, skills0: Record<string, unknown>, warnings: string[], secrets: Set<string>, ownFile: boolean): Record<string, unknown> {
  let skills = skills0;
  // `skills.sources` too is read only from the user's own file (a project, trusted or not, can't
  // point /skills at other repositories). The warning never echoes the values.
  if (!ownFile && skills.sources !== undefined) {
    const { sources: _gone, ...others } = skills;
    skills = others;
    warnings.push(`${file}: skills.sources is ignored: it is read only from your own settings file.`);
  }
  const t = skills.github_token;
  if (t === undefined) return skills;
  if (ownFile && typeof t === "string" && ENV_ONLY.test(t.trim())) return skills;
  const { github_token: _dropped, ...rest } = skills;
  if (typeof t === "string" && t.trim() !== "") {
    if (t.length >= 4 && !ENV_ONLY.test(t.trim())) secrets.add(t);
    warnings.push(
      ownFile
        ? `${file}: skills.github_token is ignored: write {env:GITHUB_TOKEN} there and keep the token in that environment variable, not in the file.`
        : `${file}: skills.github_token is ignored: it is read only from your own settings file.`,
    );
  }
  return rest;
}

// --- files --------------------------------------------------------------------------------------

async function readSource(
  file: string,
  scope: SettingsSource["scope"],
  env: NodeJS.ProcessEnv,
  required: boolean,
  warnings: string[],
  secrets: Set<string>,
  project?: { folder: string; trusted: boolean; own?: boolean },
  unreadable?: string[],
): Promise<SettingsSource | undefined> {
  const trusted = project?.trusted ?? true;
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (required) warnings.push(`${file}: --config file not found.`);
    } else {
      warnings.push(`${file}: could not be read (${code ?? "error"}).`);
      unreadable?.push(file);
    }
    return undefined;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const errors: ParseError[] = [];
  const raw: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const e = errors[0];
    const { line, col } = lineCol(text, e.offset);
    const excerpt = lineExcerpt(text, line);
    warnings.push(`${file}:${line}:${col}: ${PARSE_ERRORS[printParseErrorCode(e.error)] ?? "syntax error"}${excerpt ? `\n${excerpt}` : ""}`);
    unreadable?.push(file);
    return undefined;
  }
  if (raw === undefined && text.trim() === "") return { scope, path: file, raw: {}, settings: {}, trusted, fileDigests: {} };
  if (!isPlainObject(raw)) {
    warnings.push(`${file}: the settings file must be a JSON object.`);
    unreadable?.push(file);
    return undefined;
  }

  const baseDir = path.dirname(file);
  const substituted: Record<string, unknown> = {};
  const fileDigests: Record<string, string> = {};
  const root = project ? realOr(project.folder) : undefined;
  for (const [k, raw0] of Object.entries(raw)) {
    if (NOT_YET_SUBSTITUTED.has(k)) {
      substituted[k] = raw0;
      continue;
    }
    const v = k === "skills" && isPlainObject(raw0) ? onlyEnvToken(file, raw0, warnings, secrets, !project || project.own === true) : raw0;
    // `{secret:}` only in the user's own file (a project, trusted or not, can't reach its secrets;
    // `own`: started inside the data folder, the "project" file is the user's own file).
    const r = substitute({ [k]: v }, baseDir, env, !project || project.own ? { secretPlaceholders: true } : project.trusted ? {} : { restrictTo: project.folder });
    substituted[k] = (r.value as Record<string, unknown>)[k];
    for (const w of r.warnings) warnings.push(`${file}: ${w}`);
    collectSecretPieces(r.pieces, secrets);
    // Files inside the project can change after trust: their content (hashed) is part of trust.
    for (const piece of r.pieces) {
      if (root === undefined || piece.kind !== "file" || !piece.file) continue;
      // Lexical check first: a path outside the folder (a network share too) is never resolved here.
      if (!isInside(path.resolve(project!.folder), piece.file) && !isInside(root, piece.file)) continue;
      if (!isInside(root, realOr(piece.file))) continue;
      const key = JSON.stringify(piece.path);
      fileDigests[key] = createHash("sha256")
        .update(`${fileDigests[key] ?? ""}\0${piece.value}`)
        .digest("hex");
    }
  }
  collectSecrets(substituted, secrets);
  return { scope, path: file, raw, settings: validate(file, substituted, warnings, { text }), trusted, fileDigests };
}

export async function loadSettings(opts: LoadOptions): Promise<LoadedSettings> {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const secretValues = new Set<string>();
  const sources: SettingsSource[] = [];
  const unreadable: string[] = [];

  const global = await readSource(globalSettingsPath(opts.dataDir), "global", env, false, warnings, secretValues, undefined, unreadable);
  if (global) sources.push(global);

  const projectFile = opts.configPath ? path.resolve(opts.folder, opts.configPath) : await findProjectSettings(opts.folder);
  if (projectFile) {
    const project = await readSource(projectFile, "project", env, !!opts.configPath, warnings, secretValues, {
      folder: projectFolder(projectFile),
      trusted: opts.trustProject === true,
      own: path.resolve(projectFile).toLowerCase() === path.resolve(globalSettingsPath(opts.dataDir)).toLowerCase(),
    }, unreadable);
    if (project) sources.push(project);
  }

  if (opts.flags) {
    const flags = Object.fromEntries(Object.entries(opts.flags).filter(([, v]) => v !== undefined));
    if (Object.keys(flags).length > 0) {
      sources.push({
        scope: "flag",
        path: "command line",
        raw: flags,
        settings: validate("command line", flags, warnings),
        trusted: true,
        fileDigests: {},
      });
    }
  }

  // Belt and braces: no warning may carry a secret, whatever produced it.
  const masked = warnings.map((w) => maskSecrets(w, secretValues));

  return {
    sources,
    warnings: masked,
    secretValues,
    unreadable,
  };
}
