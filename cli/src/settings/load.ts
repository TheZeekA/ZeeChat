// Loading the settings files (spec "The settings file"): built-in defaults, then the global file
// (`<data dir>\cli\zeechat-terminal-settings.json`), then the project file (or `--config`), then flags.
//
// Each file is parsed as JSONC, substituted (`{env:}`/`{file:}` relative to that file), then
// validated one top-level key at a time so a bad section is dropped with a warning and the rest
// is kept. A file with a syntax error is skipped whole with a `file:line:col` warning. Nothing
// here throws for a bad file: the app always starts.

import fs from "node:fs/promises";
import path from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import type { z } from "zod";
import { findProjectSettings, globalSettingsPath } from "./discover";
import { mergeSettings } from "./merge";
import { DEFAULTS, Settings, SettingsShape, type ZSettings } from "./schema";
import { substitute } from "./substitute";

export interface SettingsSource {
  scope: "global" | "project" | "flag";
  path: string;
  /** The file as written (parsed, before substitution): Task 4 checks api keys for `{env:}`/`{file:}` here. */
  raw: unknown;
  /** This source's validated settings on their own (substituted, durations in ms), including `permissions`. */
  settings: ZSettings;
}

export interface LoadOptions {
  folder: string;
  dataDir: string;
  /** `--config <path>`: replaces the project file. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Command-line flags (`--model`, `--agent`, `--theme`): the highest layer. */
  flags?: Pick<ZSettings, "model" | "default_agent" | "theme">;
}

export interface LoadedSettings {
  /** Defaults + every source merged. `permissions` is absent: read it per source. */
  settings: ZSettings;
  sources: SettingsSource[];
  warnings: string[];
  /** Every resolved string in an `api_key`, `headers.*` or `env.*` field, to be masked on screen. */
  secretValues: Set<string>;
}

/** Top-level keys whose strings are not substituted yet: nothing reads them until a later phase. */
const NOT_YET_SUBSTITUTED = new Set(["agents", "lsp", "formatter", "plugins"]);

type Issue = z.core.$ZodIssue;
type AnySchema = z.core.$ZodType;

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
      return issue.origin === "array" ? `needs at least ${String(issue.minimum)} item(s)` : `must be at least ${String(issue.minimum)}`;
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
export function describeError(file: string, issue: Issue): string {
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
  const section = issue.path.length > 0 ? `; "${String(issue.path[0])}" ignored.` : ".";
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

/** Validates each top-level key on its own; unknown nested keys are dropped, other errors drop the section. */
function validate(file: string, obj: Record<string, unknown>, warnings: string[]): ZSettings {
  const out: Record<string, unknown> = {};
  const shape = SettingsShape as Record<string, AnySchema>;
  for (const [key, original] of Object.entries(obj)) {
    const schema = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (!schema) {
      warnings.push(describeError(file, { code: "unrecognized_keys", keys: [key], path: [], message: "", input: obj } as Issue));
      continue;
    }
    let value = original;
    for (let attempt = 0; attempt < 8; attempt++) {
      const r = (schema as z.ZodType).safeParse(value);
      if (r.success) {
        if (r.data !== undefined) out[key] = r.data;
        break;
      }
      const issues = r.error.issues.map((i) => ({ ...i, path: [key, ...i.path] }) as Issue);
      const unknown = issues.filter((i): i is Extract<Issue, { code: "unrecognized_keys" }> => i.code === "unrecognized_keys");
      for (const i of unknown) warnings.push(describeError(file, i));
      const other = issues.find((i) => i.code !== "unrecognized_keys");
      if (other) {
        warnings.push(describeError(file, other));
        break;
      }
      for (const i of unknown) value = withoutKeys(value, i.path.slice(1), i.keys);
    }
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
  if (isPlainObject(obj.mcp)) for (const s of entries(obj.mcp.servers)) if (isPlainObject(s)) addAll(s.env);
}

// --- files --------------------------------------------------------------------------------------

async function readSource(
  file: string,
  scope: SettingsSource["scope"],
  env: NodeJS.ProcessEnv,
  required: boolean,
  warnings: string[],
  secrets: Set<string>,
): Promise<SettingsSource | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (required) warnings.push(`${file}: --config file not found.`);
    } else {
      warnings.push(`${file}: could not be read (${code ?? "error"}).`);
    }
    return undefined;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const errors: ParseError[] = [];
  const raw: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const e = errors[0];
    const { line, col } = lineCol(text, e.offset);
    warnings.push(`${file}:${line}:${col}: ${PARSE_ERRORS[printParseErrorCode(e.error)] ?? "syntax error"}`);
    return undefined;
  }
  if (raw === undefined && text.trim() === "") return { scope, path: file, raw: {}, settings: {} };
  if (!isPlainObject(raw)) {
    warnings.push(`${file}: the settings file must be a JSON object.`);
    return undefined;
  }

  const baseDir = path.dirname(file);
  const substituted: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (NOT_YET_SUBSTITUTED.has(k)) {
      substituted[k] = v;
      continue;
    }
    const r = substitute({ [k]: v }, baseDir, env);
    substituted[k] = (r.value as Record<string, unknown>)[k];
    for (const w of r.warnings) warnings.push(`${file}: ${w}`);
  }
  collectSecrets(substituted, secrets);
  return { scope, path: file, raw, settings: validate(file, substituted, warnings) };
}

export async function loadSettings(opts: LoadOptions): Promise<LoadedSettings> {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const secretValues = new Set<string>();
  const sources: SettingsSource[] = [];

  const global = await readSource(globalSettingsPath(opts.dataDir), "global", env, false, warnings, secretValues);
  if (global) sources.push(global);

  const projectFile = opts.configPath ? path.resolve(opts.folder, opts.configPath) : await findProjectSettings(opts.folder);
  if (projectFile) {
    const project = await readSource(projectFile, "project", env, !!opts.configPath, warnings, secretValues);
    if (project) sources.push(project);
  }

  if (opts.flags) {
    const flags = Object.fromEntries(Object.entries(opts.flags).filter(([, v]) => v !== undefined));
    if (Object.keys(flags).length > 0) {
      sources.push({ scope: "flag", path: "command line", raw: flags, settings: validate("command line", flags, warnings) });
    }
  }

  // Belt and braces: no warning may carry a secret, whatever produced it.
  const masked = warnings.map((w) => {
    for (const s of secretValues) if (s.length >= 4) w = w.split(s).join("••••");
    return w;
  });

  return {
    settings: mergeSettings([DEFAULTS, ...sources.map((s) => s.settings)]),
    sources,
    warnings: masked,
    secretValues,
  };
}
