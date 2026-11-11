// Agents: the built-ins (build, plan), those in settings `agents`, and Markdown files (spec
// "Agents: build, plan and custom"). Files are `<data dir>\cli\agents\*.md` (the user's) and
// `.zeechat\agents\*.md` in the project folder (the one the project settings belong to). Front
// matter (`---` lines of `key: value`) uses the settings keys; `tools` and `permissions` are inline
// JSON; the body is the prompt. Later sources win (settings, then files; the user's, then the
// project's), none ever takes a built-in's name. An untrusted project's agents load, but without
// their allow rules, never through a link out of the project, and never in place of the user's own
// agent of the same name (as for commands).

import fs from "node:fs/promises";
import path from "node:path";
import { permissionTools } from "../settings/load";
import { ENTRY_SCHEMAS, type ZSettings } from "../settings/schema";
import { fileRefInside } from "../settings/substitute";
import { PROJECT_AGENTS_DIR, frontMatter, withoutAllow } from "../trust/risky";
import { BUILD_PROMPT, PLAN_PROMPT } from "./prompts";

export interface AgentDef {
  /** Lower case. */
  name: string;
  /** "builtin", "settings", or the agent file's path (for a project's settings agent: that file's path). */
  source: "builtin" | string;
  description?: string;
  mode: "primary" | "subagent" | "all";
  /** `<provider>/<model>`. */
  model?: string;
  /** Added after the coding-agent prompt and the project instructions. */
  prompt?: string;
  /** On/off per tool name (globs allowed for `mcp__*`). */
  tools?: Record<string, boolean>;
  /** Merged with the global rules; deny still wins. */
  permissions?: ZSettings["permissions"];
  temperature?: number;
  /** Tool rounds before it must answer. */
  maxSteps?: number;
  /** False for an agent from an untrusted project (its allow rules are already dropped). */
  trusted: boolean;
  /** Plan: only the read-only tools and the read-only shell list. */
  readOnly?: boolean;
}

/** Names a custom agent can never take: build and plan, and the sub-agents phase 3 adds. */
export const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(["build", "plan", "explore", "general"]);

/** An agent name: the file name without `.md`, letters, digits, `.`, `-`, `_`. */
const NAME = /^[\w.-]+$/;

export function builtinAgents(): AgentDef[] {
  return [
    { name: "build", source: "builtin", description: "edits files and runs commands", mode: "primary", prompt: BUILD_PROMPT, trusted: true },
    { name: "plan", source: "builtin", description: "reads and investigates, then writes a plan; changes nothing", mode: "primary", prompt: PLAN_PROMPT, trusted: true, readOnly: true },
  ];
}

/** The agents Shift+Tab cycles: mode primary or all, build and plan first. */
export function primaryAgents(agents: AgentDef[]): AgentDef[] {
  return agents.filter((a) => a.mode === "primary" || a.mode === "all");
}

type Entry = NonNullable<ZSettings["agents"]>[string];

/** An agent from a validated settings-shaped entry; allow rules dropped unless `trusted`. */
function toDef(name: string, source: string, e: Entry, trusted: boolean): AgentDef {
  const permissions = e.permissions && !trusted ? withoutAllow(e.permissions) : e.permissions;
  return {
    name,
    source,
    ...(e.description ? { description: e.description } : {}),
    mode: e.mode ?? "all",
    ...(e.model ? { model: e.model } : {}),
    ...(e.prompt ? { prompt: e.prompt } : {}),
    ...(e.tools ? { tools: e.tools } : {}),
    ...(permissions ? { permissions } : {}),
    ...(e.temperature !== undefined ? { temperature: e.temperature } : {}),
    ...(e.max_steps !== undefined ? { maxSteps: e.max_steps } : {}),
    trusted,
  };
}

/** The prompt of an agent file: everything after the front matter. */
function body(text: string): string {
  const t = text.replace(/^﻿/, "");
  const lines = t.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return t;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return t;
  let pos = 0;
  for (let i = 0; i <= end; i++) {
    const nl = t.indexOf("\n", pos);
    pos = nl < 0 ? t.length : nl + 1;
  }
  return t.slice(pos);
}

/**
 * The entry an agent file describes, or the key that is wrong. Values are validated by the same
 * schema as a settings entry, so a file can't say anything settings couldn't.
 */
function parseFile(file: string, text: string, warnings: string[]): { entry: Entry } | { key: string; why: string } {
  const fm = frontMatter(text);
  const raw: Record<string, unknown> = {};
  for (const key of ["description", "mode", "model"]) if (fm[key] !== undefined) raw[key] = fm[key];
  for (const [fmKey, key] of [["temperature", "temperature"], ["max_steps", "max_steps"], ["max-steps", "max_steps"]] as const) {
    if (fm[fmKey] !== undefined) raw[key] = fm[fmKey].trim() === "" ? Number.NaN : Number(fm[fmKey]);
  }
  for (const key of ["tools", "permissions"]) {
    if (fm[key] === undefined) continue;
    try {
      raw[key] = JSON.parse(fm[key]);
    } catch {
      return { key, why: "must be JSON on one line" };
    }
  }
  // Tool names as in a settings file: any case, and a typo is warned about (it would silently drop a deny rule).
  const perms = raw.permissions;
  if (perms && typeof perms === "object" && !Array.isArray(perms)) raw.permissions = permissionTools(file, perms as Record<string, unknown>, "permissions", warnings);
  const prompt = body(text);
  if (prompt.trim()) raw.prompt = prompt;
  const r = ENTRY_SCHEMAS.agents.safeParse(raw);
  if (r.success) return { entry: r.data };
  const issue = r.error.issues[0];
  return { key: String(issue.path[0] ?? "?"), why: issue.message };
}

async function agentFiles(base: string): Promise<string[]> {
  try {
    return (await fs.readdir(base)).map(String).filter((e) => e.toLowerCase().endsWith(".md")).sort();
  } catch {
    return [];
  }
}

/** `guard`: an untrusted project's folder; a file that links out of it (real path) is skipped with a warning. */
async function loadDir(base: string, trusted: boolean, warnings: string[], guard?: string): Promise<AgentDef[]> {
  const out: AgentDef[] = [];
  for (const rel of await agentFiles(base)) {
    const file = path.join(base, rel);
    if (guard !== undefined && fileRefInside(file, guard, guard) === undefined) {
      warnings.push(`${file}: links outside the project folder and the project isn't trusted; not read.`);
      continue;
    }
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      continue; // a folder named *.md, or unreadable
    }
    const name = rel.slice(0, -".md".length).toLowerCase();
    if (!NAME.test(name)) {
      warnings.push(`${file}: agent names may use letters, digits, ".", "-" and "_"; skipped.`);
      continue;
    }
    const parsed = parseFile(file, text, warnings);
    if ("key" in parsed) {
      warnings.push(`${file}: "${parsed.key}" ${parsed.why}; agent skipped.`);
      continue;
    }
    out.push(toDef(name, file, parsed.entry, trusted));
  }
  return out;
}

function settingsAgents(agents: ZSettings["agents"], source: string, trusted: boolean, warnings: string[]): AgentDef[] {
  const out: AgentDef[] = [];
  for (const [name, e] of Object.entries(agents ?? {})) {
    if (!NAME.test(name)) {
      warnings.push(`${source}: agent name "${name}" may use letters, digits, ".", "-" and "_"; skipped.`);
      continue;
    }
    out.push(toDef(name.toLowerCase(), source, e, trusted));
  }
  return out;
}

export interface LoadAgentsOptions {
  dataDir: string;
  /** The project folder (the one the project settings belong to: `TrustCheck.folder`). */
  folder: string;
  /** The user's own settings (the global file), never the merged ones. */
  settings: ZSettings;
  /** The project settings file (its safe settings when untrusted) and its path. */
  projectSettings?: { path: string; settings: ZSettings };
  /** Whether the project folder is trusted. */
  trusted: boolean;
}

/**
 * Layers, each agent taken whole from one source: the built-ins (never replaced); the user's own
 * (global settings, then global files); the project's (its settings, then its files). A project
 * agent named like one of the user's: trusted, the project's replaces it (said once); untrusted,
 * the user's stays.
 */
export async function loadAgents(opts: LoadAgentsOptions): Promise<{ agents: AgentDef[]; warnings: string[] }> {
  const warnings: string[] = [];
  const builtins = builtinAgents();
  const custom = new Map<string, AgentDef>();
  const add = (a: AgentDef) => {
    if (RESERVED_AGENT_NAMES.has(a.name)) {
      warnings.push(`Agent "${a.name}" from ${a.source} clashes with a built-in agent; skipped.`);
      return;
    }
    custom.set(a.name, a);
  };

  for (const a of settingsAgents(opts.settings.agents, "settings", true, warnings)) add(a);
  for (const a of await loadDir(path.join(opts.dataDir, "cli", "agents"), true, warnings)) add(a);

  const yours = new Set(custom.keys());
  const warned = new Set<string>();
  const project = [
    ...(opts.projectSettings ? settingsAgents(opts.projectSettings.settings.agents, opts.projectSettings.path, opts.trusted, warnings) : []),
    ...(await loadDir(path.join(opts.folder, PROJECT_AGENTS_DIR), opts.trusted, warnings, opts.trusted ? undefined : opts.folder)),
  ];
  for (const a of project) {
    if (yours.has(a.name) && !RESERVED_AGENT_NAMES.has(a.name)) {
      if (!opts.trusted) {
        warnings.push(`${a.source}: agent "${a.name}" is also defined by you; using yours.`);
        continue;
      }
      if (!warned.has(a.name)) {
        warned.add(a.name);
        warnings.push(`${a.source}: agent "${a.name}" replaces your own agent of the same name.`);
      }
    }
    add(a);
  }
  return { agents: [...builtins, ...custom.values()], warnings };
}

/**
 * Settings `default_agent` against the agents loaded: a name that isn't a primary agent gives a
 * start warning and `agent: "build"` to start the session in (so the session doesn't warn again).
 */
export function checkDefaultAgent(agents: AgentDef[], wanted: string | undefined): { agent?: string; warning?: string } {
  if (wanted === undefined) return {};
  const n = wanted.trim().toLowerCase();
  if (primaryAgents(agents).some((a) => a.name === n)) return {};
  return { agent: "build", warning: `default_agent "${wanted}" isn't an agent here; using build.` };
}
