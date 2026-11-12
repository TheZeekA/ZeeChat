// What in a project's settings can make something run (spec "Trust"), and the project's settings
// with exactly those parts taken out ("Use safe settings only").
//
// Labels are shown on the trust screen and stored in trust.json, so they never carry a value
// that may be a secret: they are built from the file as written (placeholders kept), env and
// header values are only named, and known secrets are masked. A part's key carries a short
// fingerprint of the entry as written plus the hashed content of `{file:}`s inside the project it
// uses, so editing either brings the trust screen back; an `{env:}` value never counts.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { NOT_YET_SUBSTITUTED } from "../settings/load";
import { maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { fileRefInside } from "../settings/substitute";

export type RiskyKind =
  | "allow-rule"
  | "mcp-server"
  | "shell"
  | "command-agent"
  | "agent-file"
  | "provider"
  | "plugin"
  | "lsp"
  | "formatter"
  | "substitution";

export interface RiskyPart {
  kind: RiskyKind;
  /** One line for the trust screen (known secrets masked). */
  label: string;
  /** Stable identity of the part (and a fingerprint of what the label leaves out). */
  key: string;
  /**
   * What trust compares: a hash of the key and the label before masking, so which values happen to
   * be secrets in this load (they differ before and after trust) never makes a part look changed.
   */
  id?: string;
}

/** `{env:…}`/`{file:…}` placeholders (as in settings/substitute.ts). */
const PLACEHOLDER = /\{(env|file):([^{}]*)\}/g;

/** Where project command files live, relative to the project folder. */
export const PROJECT_COMMANDS_DIR = path.join(".zeechat", "commands");

/** Where project agent files live, relative to the project folder. */
export const PROJECT_AGENTS_DIR = path.join(".zeechat", "agents");

const isPlainObject =(v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const q = (s: string) => JSON.stringify(s);

/** JSON with sorted keys, so the fingerprint does not depend on key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isPlainObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const fingerprint = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex").slice(0, 12);

function at(obj: unknown, ...keys: (string | number)[]): unknown {
  let cur = obj;
  for (const k of keys) cur = Array.isArray(cur) && typeof k === "number" ? cur[k] : isPlainObject(cur) ? cur[String(k)] : undefined;
  return cur;
}

const dotted = (p: (string | number)[]) =>
  p.reduce<string>((acc, seg) => (typeof seg === "number" ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), "");

/**
 * Controller ruling R5: every `{env:}` in the project file as written, and every `{file:}` that
 * points outside the project folder, is a part to trust (untrusted, it stays empty with a warning).
 * Keys that are not substituted yet (later phases) are skipped.
 */
function substitutionParts(raw: unknown, settingsFile: string | undefined, folder: string): Array<{ key: string; label: string }> {
  const out: Array<{ key: string; label: string }> = [];
  const baseDir = settingsFile ? path.dirname(settingsFile) : folder;
  const walk = (v: unknown, p: (string | number)[]) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(PLACEHOLDER)) {
        if (m[1] === "file" && fileRefInside(m[2], baseDir, folder) !== undefined) continue;
        out.push({ key: `substitution:${dotted(p)}:${m[0]}`, label: `uses ${m[0]} in ${dotted(p)}` });
      }
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...p, i]));
    else if (isPlainObject(v)) for (const [k, x] of Object.entries(v)) walk(x, [...p, k]);
  };
  if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) if (!NOT_YET_SUBSTITUTED.has(k)) walk(v, [k]);
  }
  return out;
}

type Permissions = NonNullable<ZSettings["permissions"]>;

function allowParts(perms: Permissions | undefined, keyPrefix: string, labelPrefix: string): RiskyPart[] {
  const out: RiskyPart[] = [];
  for (const [tool, rule] of Object.entries(perms ?? {})) {
    if (rule === "allow") {
      out.push({ kind: "allow-rule", key: `${keyPrefix}.${tool}`, label: `${labelPrefix}: ${tool} allow (every use)` });
    } else if (isPlainObject(rule)) {
      for (const [pattern, effect] of Object.entries(rule)) {
        if (effect === "allow") out.push({ kind: "allow-rule", key: `${keyPrefix}.${tool}:${pattern}`, label: `${labelPrefix}: ${tool} allow ${q(pattern)}` });
      }
    }
  }
  return out;
}

const envNames = (env: Record<string, string> | undefined) => Object.keys(env ?? {}).sort();

/** The `description`/`agent`/`model` front matter of a command file (`---` lines `key: value`). */
export function frontMatter(text: string): Record<string, string> {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const out: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") return out;
    const m = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1);
    out[m[1].toLowerCase()] = value;
  }
  return {}; // no closing line: not front matter
}

/** `.zeechat/commands/**\/*.md` with an `agent` in their front matter (sub-folders become `folder:name`). */
async function commandFileParts(folder: string): Promise<RiskyPart[]> {
  const base = path.join(folder, PROJECT_COMMANDS_DIR);
  let entries: string[];
  try {
    entries = (await fs.readdir(base, { recursive: true })).map(String);
  } catch {
    return [];
  }
  const out: RiskyPart[] = [];
  for (const rel of entries.filter((e) => e.toLowerCase().endsWith(".md")).sort()) {
    let text: string;
    try {
      text = await fs.readFile(path.join(base, rel), "utf8");
    } catch {
      continue; // a folder named *.md, or unreadable
    }
    const agent = frontMatter(text).agent;
    if (!agent) continue;
    const segs = rel.split(/[\\/]/);
    const name = segs.join(":").slice(0, -".md".length);
    const shown = [".zeechat", "commands", ...segs].join("/");
    out.push({ kind: "command-agent", key: `command-file:${segs.join("/").toLowerCase()}`, label: `command "/${name}" (${shown}) runs as agent ${q(agent)}` });
  }
  return out;
}

/** The allow rules in a `permissions` value, as short phrases (`shell "*"`, `edit (every use)`). */
function allowPhrases(perms: unknown): string[] {
  const out: string[] = [];
  if (!isPlainObject(perms)) return out;
  for (const [tool, rule] of Object.entries(perms)) {
    if (rule === "allow") out.push(`${tool} (every use)`);
    else if (isPlainObject(rule)) for (const [pattern, effect] of Object.entries(rule)) if (effect === "allow") out.push(`${tool} ${q(pattern)}`);
  }
  return out;
}

/**
 * `.zeechat/agents/*.md` whose front matter `permissions` (inline JSON) holds an allow rule. One
 * part per agent, keyed by its name; the label lists the rules, so editing them asks again. A
 * `permissions` value that isn't valid JSON grants nothing (the agent loader skips such a file).
 */
async function agentFileParts(folder: string): Promise<RiskyPart[]> {
  const base = path.join(folder, PROJECT_AGENTS_DIR);
  let entries: string[];
  try {
    entries = (await fs.readdir(base)).map(String);
  } catch {
    return [];
  }
  const out: RiskyPart[] = [];
  for (const file of entries.filter((e) => e.toLowerCase().endsWith(".md")).sort()) {
    let text: string;
    try {
      text = await fs.readFile(path.join(base, file), "utf8");
    } catch {
      continue;
    }
    const raw = frontMatter(text).permissions;
    if (!raw) continue;
    let perms: unknown;
    try {
      perms = JSON.parse(raw);
    } catch {
      continue;
    }
    const allows = allowPhrases(perms);
    if (!allows.length) continue;
    const name = file.slice(0, -".md".length).toLowerCase();
    out.push({ kind: "agent-file", key: `agent-file:${name}`, label: `agent ${q(name)} (${[".zeechat", "agents", file].join("/")}) allows: ${allows.join(", ")}` });
  }
  return out;
}

export interface RiskyOptions {
  /** The file as written: labels show it (placeholders kept) and fingerprints use it. */
  raw?: unknown;
  /** `SettingsSource.fileDigests`: hashes of `{file:}` contents inside the project, by JSON key path. */
  fileDigests?: Record<string, string>;
  /** Values to mask in labels (`LoadedSettings.secretValues`). */
  secrets?: Set<string>;
  /** The project settings file, for `{file:}` references relative to it (R5). */
  file?: string;
}

/**
 * Every part of a project's settings (and its `.zeechat/commands` files) that can run a program,
 * auto-allow a tool, or send prompts somewhere new. `folder` is the project folder.
 *
 * Labels come from the file as written (`opts.raw`), so `--token {env:GH_TOKEN}` shows the
 * placeholder, never the value, and secrets are masked on top. A key's fingerprint covers the entry
 * as written plus the hashed content of any `{file:}` inside the project it uses, never an
 * `{env:}` value: changing a file in the repo re-prompts, changing the environment does not.
 */
export async function riskyParts(project: ZSettings, folder: string, opts: RiskyOptions = {}): Promise<RiskyPart[]> {
  const { raw, fileDigests = {}, secrets } = opts;
  const parts: RiskyPart[] = [];
  const mask = (s: string) => maskSecrets(s, secrets ?? []);
  const add = (kind: RiskyKind, key: string, label: string) =>
    parts.push({ kind, key, label: mask(label), id: createHash("sha256").update(`${key}\n${label}`).digest("hex") });

  type Keys = (string | number)[];
  /** The value as written at `keys` (falls back to the parsed value when there is no raw). */
  const written = (value: unknown, ...keys: Keys) => {
    const r = raw === undefined ? undefined : at(raw, ...keys);
    return r === undefined ? value : r;
  };
  const str = (value: unknown, ...keys: Keys) => {
    const w = written(value, ...keys);
    return typeof w === "string" ? w : String(value);
  };
  const cmd = (value: string[], ...keys: Keys) => {
    const w = written(value, ...keys);
    return (Array.isArray(w) ? w : value).map(String).join(" ");
  };
  const fp = (value: unknown, ...keys: Keys) => {
    const prefix = JSON.stringify(keys).slice(0, -1);
    const files = Object.entries(fileDigests)
      .filter(([k]) => k === `${prefix}]` || k.startsWith(`${prefix},`))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return fingerprint({ written: written(value, ...keys), files });
  };

  for (const p of allowParts(project.permissions, "permissions", "permissions")) add(p.kind, p.key, p.label);
  for (const [name, a] of Object.entries(project.agents ?? {})) {
    for (const p of allowParts(a.permissions, `agents.${name}.permissions`, `agent ${q(name)} permissions`)) add(p.kind, p.key, p.label);
  }

  for (const [name, s] of Object.entries(project.mcp?.servers ?? {})) {
    const env = envNames(s.env);
    add(
      "mcp-server",
      `mcp.servers.${name}#${fp(s, "mcp", "servers", name)}`,
      `MCP server ${q(name)}: ${cmd(s.command, "mcp", "servers", name, "command")}${env.length ? ` (env: ${env.join(", ")})` : ""}`,
    );
  }
  // Hiding a desktop MCP server, like hiding a provider, needs trust (controller ruling).
  for (const name of new Set(project.mcp?.disabled ?? [])) {
    add("mcp-server", `mcp.disabled.${name}`, `hides MCP server ${q(name)}`);
  }

  if (project.shell?.program !== undefined) {
    add("shell", `shell.program#${fp(project.shell.program, "shell", "program")}`, `shell program: ${str(project.shell.program, "shell", "program")}`);
  }
  if (project.shell?.env !== undefined) {
    add("shell", `shell.env#${fp(project.shell.env, "shell", "env")}`, `shell env: ${envNames(project.shell.env).join(", ")}`);
  }

  for (const [name, c] of Object.entries(project.commands ?? {})) {
    if (c.agent !== undefined) {
      add("command-agent", `commands.${name}#${fp(c.agent, "commands", name, "agent")}`, `command "/${name}" runs as agent ${q(str(c.agent, "commands", name, "agent"))}`);
    }
  }
  for (const p of await commandFileParts(folder)) add(p.kind, p.key, p.label);
  for (const p of await agentFileParts(folder)) add(p.kind, p.key, p.label);

  for (const [name, p] of Object.entries(project.providers ?? {})) {
    const url = p.base_url === undefined ? `the default ${p.kind} address` : str(p.base_url, "providers", name, "base_url");
    add("provider", `providers.${name}#${fp(p, "providers", name)}`, `provider ${q(name)}: ${url}`);
  }
  // Hiding a desktop provider changes which models a cloned repo leaves you with (controller ruling).
  for (const name of new Set(project.disabled_providers ?? [])) {
    add("provider", `disabled_providers.${name}`, `hides provider ${q(name)}`);
  }

  (project.plugins ?? []).forEach((p, i) => {
    const where = typeof p === "string" ? p : p.path;
    add("plugin", `plugins:${where}#${fp(p, "plugins", i)}`, `plugin ${where}`);
  });
  for (const [name, l] of Object.entries(project.lsp ?? {})) {
    if (l.command) add("lsp", `lsp.${name}#${fp(l, "lsp", name)}`, `language server ${q(name)}: ${cmd(l.command, "lsp", name, "command")}`);
  }
  for (const [name, f] of Object.entries(project.formatter ?? {})) {
    if (f.command) add("formatter", `formatter.${name}#${fp(f, "formatter", name)}`, `formatter ${q(name)}: ${cmd(f.command, "formatter", name, "command")}`);
  }
  for (const s of substitutionParts(raw, opts.file, folder)) add("substitution", s.key, s.label);
  return parts;
}

export function withoutAllow(perms: Permissions): Permissions {
  const out: Permissions = {};
  for (const [tool, rule] of Object.entries(perms)) {
    if (rule === "allow") continue;
    out[tool] = isPlainObject(rule) ? Object.fromEntries(Object.entries(rule).filter(([, e]) => e !== "allow")) : rule;
  }
  return out;
}

/**
 * The project's settings with exactly the risky parts removed: allow rules (also inside agents),
 * MCP servers and `mcp.disabled`, the shell program and env, providers and `disabled_providers`, the `agent` of commands, plugins, and
 * language-server/formatter entries that name a command. Everything else is kept. (Command files
 * in `.zeechat/commands` are not settings: their loader drops `agent` when the folder is not trusted.)
 */
export function safeSettings(project: ZSettings): ZSettings {
  const s = structuredClone(project);
  if (s.permissions) s.permissions = withoutAllow(s.permissions);
  if (s.agents) {
    for (const a of Object.values(s.agents)) if (a.permissions) a.permissions = withoutAllow(a.permissions);
  }
  if (s.mcp) {
    delete s.mcp.servers;
    delete s.mcp.disabled;
  }
  if (s.shell) {
    delete s.shell.program;
    delete s.shell.env;
  }
  delete s.providers;
  delete s.disabled_providers;
  // A project can't point /skills at other repositories or bring its own GitHub token. (Both are
  // already dropped when any project file is read, trusted or not: settings/load.ts reads
  // `skills.sources` and `skills.github_token` only from the user's own file; kept here as a second line.)
  if (s.skills) {
    delete s.skills.sources;
    delete s.skills.github_token;
  }
  if (s.commands) {
    for (const c of Object.values(s.commands)) delete c.agent;
  }
  delete s.plugins;
  if (s.lsp) s.lsp = Object.fromEntries(Object.entries(s.lsp).filter(([, l]) => !l.command));
  if (s.formatter) s.formatter = Object.fromEntries(Object.entries(s.formatter).filter(([, f]) => !f.command));
  return s;
}
