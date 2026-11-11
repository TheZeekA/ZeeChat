// What in a project's settings can make something run (spec "Trust"), and the project's settings
// with exactly those parts taken out ("Use safe settings only").
//
// Labels are shown on the trust screen and stored in trust.json, so they never carry a value
// that may be a secret: env and header values are named, never shown. A part's key carries a
// short fingerprint of what the label leaves out (env values, headers, the api_key token), so
// changing one of those brings the trust screen back. The fingerprint is taken from the file as
// written (`raw`, where `{env:NAME}` is still a token) when the caller has it.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ZSettings } from "../settings/schema";

export type RiskyKind = "allow-rule" | "mcp-server" | "shell" | "command-agent" | "provider" | "plugin" | "lsp" | "formatter";

export interface RiskyPart {
  kind: RiskyKind;
  /** One line for the trust screen. */
  label: string;
  /** Stable identity of the part (and a fingerprint of what the label leaves out). */
  key: string;
}

/** Where project command files live, relative to the project folder. */
export const PROJECT_COMMANDS_DIR = path.join(".zeechat", "commands");

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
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

function at(obj: unknown, ...keys: string[]): unknown {
  let cur = obj;
  for (const k of keys) cur = isPlainObject(cur) ? cur[k] : undefined;
  return cur;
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

const envNames = (env: Record<string, string> | undefined) => Object.keys(env ?? {});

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

/**
 * Every part of a project's settings (and its `.zeechat/commands` files) that can run a program,
 * auto-allow a tool, or send prompts somewhere new. `folder` is the project folder; `raw` is the
 * file as written, used only for fingerprints.
 */
export async function riskyParts(project: ZSettings, folder: string, raw?: unknown): Promise<RiskyPart[]> {
  const parts: RiskyPart[] = [];
  const fp = (value: unknown, ...keys: string[]) => fingerprint(raw === undefined ? value : at(raw, ...keys));

  parts.push(...allowParts(project.permissions, "permissions", "permissions"));
  for (const [name, a] of Object.entries(project.agents ?? {})) {
    parts.push(...allowParts(a.permissions, `agents.${name}.permissions`, `agent ${q(name)} permissions`));
  }

  for (const [name, s] of Object.entries(project.mcp?.servers ?? {})) {
    const env = envNames(s.env);
    parts.push({
      kind: "mcp-server",
      key: `mcp.servers.${name}#${fp(s, "mcp", "servers", name)}`,
      label: `MCP server ${q(name)}: ${s.command.join(" ")}${env.length ? ` (env: ${env.join(", ")})` : ""}`,
    });
  }

  if (project.shell?.program !== undefined) {
    parts.push({ kind: "shell", key: "shell.program", label: `shell program: ${project.shell.program}` });
  }
  if (project.shell?.env !== undefined) {
    parts.push({ kind: "shell", key: `shell.env#${fp(project.shell.env, "shell", "env")}`, label: `shell env: ${envNames(project.shell.env).join(", ")}` });
  }

  for (const [name, c] of Object.entries(project.commands ?? {})) {
    if (c.agent) parts.push({ kind: "command-agent", key: `commands.${name}`, label: `command "/${name}" runs as agent ${q(c.agent)}` });
  }
  parts.push(...(await commandFileParts(folder)));

  for (const [name, p] of Object.entries(project.providers ?? {})) {
    parts.push({
      kind: "provider",
      key: `providers.${name}#${fp(p, "providers", name)}`,
      label: `provider ${q(name)}: ${p.base_url ?? `the default ${p.kind} address`}`,
    });
  }

  (project.plugins ?? []).forEach((p) => {
    const where = typeof p === "string" ? p : p.path;
    parts.push({ kind: "plugin", key: `plugins:${where}#${fingerprint(p)}`, label: `plugin ${where}` });
  });
  for (const [name, l] of Object.entries(project.lsp ?? {})) {
    if (l.command) parts.push({ kind: "lsp", key: `lsp.${name}`, label: `language server ${q(name)}: ${l.command.join(" ")}` });
  }
  for (const [name, f] of Object.entries(project.formatter ?? {})) {
    if (f.command) parts.push({ kind: "formatter", key: `formatter.${name}`, label: `formatter ${q(name)}: ${f.command.join(" ")}` });
  }
  return parts;
}

function withoutAllow(perms: Permissions): Permissions {
  const out: Permissions = {};
  for (const [tool, rule] of Object.entries(perms)) {
    if (rule === "allow") continue;
    out[tool] = isPlainObject(rule) ? Object.fromEntries(Object.entries(rule).filter(([, e]) => e !== "allow")) : rule;
  }
  return out;
}

/**
 * The project's settings with exactly the risky parts removed: allow rules (also inside agents),
 * MCP servers, the shell program and env, providers, the `agent` of commands, plugins, and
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
  }
  if (s.shell) {
    delete s.shell.program;
    delete s.shell.env;
  }
  delete s.providers;
  if (s.commands) {
    for (const c of Object.values(s.commands)) delete c.agent;
  }
  delete s.plugins;
  if (s.lsp) s.lsp = Object.fromEntries(Object.entries(s.lsp).filter(([, l]) => !l.command));
  if (s.formatter) s.formatter = Object.fromEntries(Object.entries(s.formatter).filter(([, f]) => !f.command));
  return s;
}
