// Slash commands: the built-ins and the user's custom ones (spec "Custom commands").
//
// Custom commands come from settings `commands`, from `<data dir>\cli\commands\**\*.md` (global)
// and from `.zeechat\commands\**\*.md` in the project folder (the folder the project settings
// belong to). A file in a sub-folder is `folder:name`. Front matter (`---` lines of `key: value`)
// may give `description`, `agent` and `model`; the rest of the file is the template. Later sources
// win over earlier ones (settings, then global files, then project files); none ever replaces a
// built-in. An untrusted project's command files load, but without their `agent`, never through a
// link out of the project, and never in place of the user's own command of the same name.

import fs from "node:fs/promises";
import path from "node:path";
import { guideNotice, openUserGuide } from "../guide";
import { INIT_PROMPT } from "../instructions/load";
import type { ZSettings } from "../settings/schema";
import { fileRefInside } from "../settings/substitute";
import { PROJECT_COMMANDS_DIR, frontMatter } from "../trust/risky";
import type { ModelRef } from "../config/state";

/** What a built-in command can do to the screen. */
export interface CommandCtx {
  notice(text: string, tone?: "info" | "warn" | "error"): void;
  openModelPicker(): void;
  newSession(): void;
  exit(): void;
  showPermissions(): void;
  /** `/auto`: shows auto-approve's state, or turns it on or off for the project. */
  autoApprove(mode: "show" | "on" | "off"): void;
  /** `/theme`: the theme picker. */
  openThemePicker(): void;
  /** `/sessions`: the earlier sessions in this folder. */
  openSessionPicker(): void;
  /** `/git`: the repository panel. */
  openGit?(): void;
  /** `/skills`: installed skills and the public skills index. */
  openSkills?(): void;
  /** `/mcp`: the MCP server screen. */
  openMcp?(): void;
  /** `/copy`: puts the last reply's code block (`arg`: its number), or all of the reply (`all`), on the clipboard. */
  copy?(arg: string): void;
  /** `/export`: writes the session as Markdown into the folder (asks like an edit); shows the result as a notice. */
  exportSession(): Promise<string>;
  /** `/compact`: summarises the older turns now; the notice text. Esc stops it. */
  compact(): Promise<string>;
  /** `/config`: the settings in effect; `reload` reloads them first. */
  showConfig(reload?: boolean): void;
  /** Sends `text` as a user turn, shown in the transcript as `shown`. */
  sendPrompt(text: string, shown: string): void;
  /** `/undo`: puts back the agent's file changes of the last turn that made any, and removes the turn. */
  undo(): void;
  /** `/redo`: re-applies what the last `/undo` took back. */
  redo(): void;
  /** `/plan`, `/build`, `/agent <name>`: the agent from the next message on (or the error text as a notice). */
  switchAgent(name: string): void;
  /** `/agent` alone: the primary agents and the one in use. */
  listAgents(): void;
  /** Every command, for /help. */
  commands: CommandDef[];
  /** The keys in effect (settings `keybinds`), for /help's key lines. */
  keys?: HelpKeys;
  /** `/guide`: opens the user guide; the notice text. Default: the real browser (cli/src/guide.ts). */
  openGuide?: () => Promise<string>;
}

/** /help's key names (`keyLabel` of each spec). */
export interface HelpKeys {
  submit: string;
  newline: string;
  stop: string;
  details: string;
  sessions?: string;
  undo?: string;
  agent_cycle?: string;
}

const DEFAULT_HELP_KEYS: HelpKeys = { submit: "Enter", newline: "Ctrl+J", stop: "Esc", details: "Tab", sessions: "Ctrl+R", undo: "Ctrl+Z", agent_cycle: "Shift+Tab" };

export interface CommandDef {
  /** Without the slash; `folder:name` for a file in a sub-folder. */
  name: string;
  description: string;
  /** "builtin", "settings", or the command file's path. */
  source: "builtin" | string;
  run?: (args: string, ctx: CommandCtx) => void | Promise<void>;
  template?: string;
  /** The agent that runs this command's turn (the screen's own agent doesn't change). */
  agent?: string;
  /** `<provider>/<model>` for the one turn the command sends. */
  model?: string;
  /** Only while no reply is running (it sends a turn). Custom commands always are. */
  idle?: boolean;
}

/** Built-in names a custom command can never take: this phase's and the ones later phases add. */
export const BUILTIN_NAMES: ReadonlySet<string> = new Set([
  "model", "agent", "new", "sessions", "undo", "redo", "plan", "build", "theme", "config", "permissions", "auto",
  "mcp", "skills", "lsp", "plugins", "init", "compact", "export", "help", "guide", "exit", "quit", "clear", "git", "copy",
]);

/** Other names for a built-in. */
const ALIASES: Record<string, string> = { quit: "exit", clear: "new" };

/** A command name: segments of letters, digits, `.`, `-`, `_`, joined by `:`. */
const NAME = /^[\w.-]+(?::[\w.-]+)*$/;

export function builtinCommands(): CommandDef[] {
  const b = (name: string, description: string, run: CommandDef["run"], extra: Partial<CommandDef> = {}): CommandDef => ({
    name,
    description,
    source: "builtin",
    run,
    ...extra,
  });
  return [
    b("model", "choose the model", (_a, ctx) => ctx.openModelPicker()),
    b("plan", "switch to the plan agent (read-only)", (_a, ctx) => ctx.switchAgent("plan")),
    b("build", "switch to the build agent", (_a, ctx) => ctx.switchAgent("build")),
    b("agent", "list the agents; /agent <name> switches", (a, ctx) => (a.trim() ? ctx.switchAgent(a.trim()) : ctx.listAgents())),
    b("new", "start a fresh session in this folder (also /clear)", (_a, ctx) => ctx.newSession()),
    b("sessions", "list earlier sessions in this folder; Enter resumes", (_a, ctx) => ctx.openSessionPicker()),
    b("init", "write an AGENTS.md for this project", (_a, ctx) => ctx.sendPrompt(INIT_PROMPT, "/init"), { idle: true }),
    b("undo", "put back the files the agent changed in the last turn, and remove the turn", (_a, ctx) => ctx.undo(), { idle: true }),
    b("redo", "re-apply what /undo took back", (_a, ctx) => ctx.redo(), { idle: true }),
    b("export", "save this session as a Markdown file in the folder", async (_a, ctx) => ctx.notice(await ctx.exportSession()), { idle: true }),
    b("compact", "summarise the older part of the conversation to free up context", async (_a, ctx) => ctx.notice(await ctx.compact()), { idle: true }),
    b("git", "show this repository's state; commit, push, connect, sign in", (_a, ctx) =>
      ctx.openGit ? ctx.openGit() : ctx.notice("The git panel isn't available here.", "warn"),
    ),
    b("mcp", "manage MCP servers: restart, start, stop, remove", (_a, ctx) =>
      ctx.openMcp ? ctx.openMcp() : ctx.notice("MCP servers aren't available here.", "warn"),
    ),
    b("skills", "browse, install and manage skills: turn on/off, update, remove", (_a, ctx) =>
      ctx.openSkills ? ctx.openSkills() : ctx.notice("Skills aren't available here.", "warn"),
    ),
    b("copy", "copy the last code block (or click one); /copy 2 the second, /copy all the reply", (a, ctx) =>
      ctx.copy ? ctx.copy(a.trim()) : ctx.notice("Copying isn't available here.", "warn"),
    ),
    b("permissions", "show the permission rules; remove saved ones", (_a, ctx) => ctx.showPermissions()),
    b("auto", "auto-approve in this project: /auto on runs actions without asking, /auto off", (a, ctx) => {
      const sub = a.trim().toLowerCase();
      if (sub && sub !== "on" && sub !== "off") return ctx.notice(`/auto takes "on", "off" or nothing, not "${a.trim()}".`, "warn");
      ctx.autoApprove(sub === "on" || sub === "off" ? sub : "show");
    }),
    b("theme", "choose the colour theme (previews as you move)", (_a, ctx) => ctx.openThemePicker()),
    b("config", "show the settings in effect; /config reload rereads the files", (a, ctx) => {
      const sub = a.trim().toLowerCase();
      if (sub && sub !== "reload") return ctx.notice(`/config takes nothing or "reload", not "${a.trim()}".`, "warn");
      ctx.showConfig(sub === "reload");
    }),
    b("help", "show this help", (_a, ctx) => ctx.notice(helpText(ctx.commands, ctx.keys))),
    b("guide", "open the user guide in your browser", async (_a, ctx) =>
      ctx.notice(await (ctx.openGuide ?? (async () => guideNotice(await openUserGuide())))()),
    ),
    b("exit", "quit", (_a, ctx) => ctx.exit()),
  ];
}

const keysHelp = (k: HelpKeys) => [
  "Keys:",
  `  ${k.submit} send · ${k.newline} or a trailing \\ adds a line · ${k.stop} stops the reply`,
  `  / lists the commands · PgUp/PgDn or the mouse wheel scroll · ${k.details} shows thinking and diffs`,
  `  ${k.sessions ?? "Ctrl+R"} opens earlier sessions · ${k.undo ?? "Ctrl+Z"} in an empty box undoes · Ctrl+C twice quits`,
  `  ${k.agent_cycle ?? "Shift+Tab"} switches agent · hold Shift to select text with the mouse`,
];

/** /help: the built-ins, then the custom commands, each with its description, then the keys in effect. */
export function helpText(commands: CommandDef[], keys: HelpKeys = DEFAULT_HELP_KEYS): string {
  const builtin = commands.filter((c) => c.source === "builtin");
  const custom = commands.filter((c) => c.source !== "builtin");
  const width = Math.min(24, Math.max(8, ...commands.map((c) => c.name.length + 1)));
  const row = (c: CommandDef) => `  ${`/${c.name}`.padEnd(width)}  ${c.description}`.trimEnd();
  return [
    "Commands:",
    ...builtin.map(row),
    ...(custom.length ? ["Custom commands:", ...custom.map(row)] : []),
    ...keysHelp(keys),
    "Full guide: /guide (opens in your browser)",
  ].join("\n");
}

/** `/name args` → name (lower case) and the rest; undefined when the text isn't a command. */
export function parseCommandLine(text: string): { name: string; args: string } | undefined {
  const m = /^\/([\w.:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  return { name: m[1].toLowerCase(), args: (m[2] ?? "").trim() };
}

export function findCommand(commands: CommandDef[], name: string): CommandDef | undefined {
  const n = ALIASES[name.toLowerCase()] ?? name.toLowerCase();
  return commands.find((c) => c.name.toLowerCase() === n);
}

/**
 * A command's `model` (`<provider name, id or settings key>/<model id>`; model ids may hold `/`)
 * among the models on offer.
 */
export function resolveModel(models: Array<{ ref: ModelRef; provider: string }>, wanted: string): ModelRef | undefined {
  for (let i = wanted.indexOf("/"); i > 0; i = wanted.indexOf("/", i + 1)) {
    const who = wanted.slice(0, i).trim().toLowerCase();
    const modelId = wanted.slice(i + 1).trim();
    const hit = models.find((m) => {
      if (m.ref.modelId !== modelId) return false;
      const id = m.ref.providerId.toLowerCase();
      return id === who || m.provider.trim().toLowerCase() === who || (id.startsWith("settings:") && id.slice("settings:".length) === who);
    });
    if (hit) return { ...hit.ref };
  }
  return undefined;
}

/** The template of a command file: everything after the front matter. */
function body(text: string): string {
  const t = text.replace(/^﻿/, "");
  const lines = t.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return t;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return t;
  // Keep the original line endings of the body.
  let pos = 0;
  for (let i = 0; i <= end; i++) {
    const nl = t.indexOf("\n", pos);
    pos = nl < 0 ? t.length : nl + 1;
  }
  return t.slice(pos);
}

const firstLine = (template: string) => {
  // (A `---` line is an unclosed front matter's opening, not a description.)
  const line = template.split(/\r?\n/).find((l) => l.trim() && l.trim() !== "---") ?? "";
  return line.trim().length > 60 ? `${line.trim().slice(0, 59)}…` : line.trim();
};

async function commandFiles(base: string): Promise<string[]> {
  try {
    return (await fs.readdir(base, { recursive: true })).map(String).filter((e) => e.toLowerCase().endsWith(".md")).sort();
  } catch {
    return [];
  }
}

/**
 * The command files under `base`. `guard` (an untrusted project's folder): each file, and so the
 * command folder itself, must be inside it lexically and through links (real paths) before it is
 * read; a link or junction out of the project is skipped with a warning.
 */
async function loadDir(base: string, keepAgent: boolean, warnings: string[], guard?: string): Promise<CommandDef[]> {
  const out: CommandDef[] = [];
  for (const rel of await commandFiles(base)) {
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
    const name = rel.split(/[\\/]/).join(":").slice(0, -".md".length);
    if (!NAME.test(name)) {
      warnings.push(`${file}: command names may use letters, digits, ".", "-" and "_"; skipped.`);
      continue;
    }
    const fm = frontMatter(text);
    const template = body(text);
    out.push({
      name,
      description: fm.description || firstLine(template),
      source: file,
      template,
      ...(fm.agent && keepAgent ? { agent: fm.agent } : {}),
      ...(fm.model ? { model: fm.model } : {}),
    });
  }
  return out;
}

export interface LoadCommandsOptions {
  /** The project folder (the one the project settings belong to: `TrustCheck.folder`). */
  folder: string;
  dataDir: string;
  /**
   * The user's own settings (the global file): its `commands` are the user's. Never the merged
   * effective settings, which would let a project's entry rewrite part of the user's.
   */
  settings: ZSettings;
  /** The project settings file (its safe settings when untrusted) and its path, for warnings. */
  projectSettings?: { path: string; settings: ZSettings };
  /** Whether the project folder is trusted (its commands keep their `agent`). */
  trusted: boolean;
  /** The built-ins (default `builtinCommands()`). */
  builtins?: CommandDef[];
}

function settingsCommands(commands: ZSettings["commands"], source: string, keepAgent: boolean, warnings: string[]): CommandDef[] {
  const out: CommandDef[] = [];
  for (const [name, c] of Object.entries(commands ?? {})) {
    if (!NAME.test(name)) {
      warnings.push(`${source}: command name "${name}" may use letters, digits, ".", "-" and "_"; skipped.`);
      continue;
    }
    out.push({
      name,
      description: c.description || firstLine(c.template),
      source,
      template: c.template,
      ...(c.agent && keepAgent ? { agent: c.agent } : {}),
      ...(c.model ? { model: c.model } : {}),
    });
  }
  return out;
}

/**
 * Layers, each command taken whole from one source: the built-ins (never replaced); the user's own
 * (global settings `commands`, then global files); the project's (its settings `commands`, then
 * its files). A project command named like one of the user's: trusted, the project's replaces it
 * (said once); untrusted, the user's stays.
 */
export async function loadCommands(opts: LoadCommandsOptions): Promise<{ commands: CommandDef[]; warnings: string[] }> {
  const warnings: string[] = [];
  const builtins = opts.builtins ?? builtinCommands();
  const custom = new Map<string, CommandDef>();
  const add = (c: CommandDef, from: string) => {
    if (BUILTIN_NAMES.has(c.name.toLowerCase()) || builtins.some((b) => b.name === c.name.toLowerCase())) {
      warnings.push(`/${c.name} from ${from} clashes with a built-in command; skipped.`);
      return false;
    }
    custom.set(c.name.toLowerCase(), c);
    return true;
  };

  for (const c of settingsCommands(opts.settings.commands, "settings", true, warnings)) add(c, "settings");
  for (const c of await loadDir(path.join(opts.dataDir, "cli", "commands"), true, warnings)) add(c, c.source);

  const yours = new Set(custom.keys());
  const warned = new Set<string>();
  const project = [
    ...(opts.projectSettings ? settingsCommands(opts.projectSettings.settings.commands, opts.projectSettings.path, opts.trusted, warnings) : []),
    ...(await loadDir(path.join(opts.folder, PROJECT_COMMANDS_DIR), opts.trusted, warnings, opts.trusted ? undefined : opts.folder)),
  ];
  for (const c of project) {
    const key = c.name.toLowerCase();
    if (yours.has(key)) {
      if (!opts.trusted) {
        warnings.push(`${c.source}: /${c.name} is also defined by you; using yours.`);
        continue;
      }
      if (!warned.has(key)) {
        warned.add(key);
        warnings.push(`${c.source}: /${c.name} replaces your own command of the same name.`);
      }
    }
    add(c, c.source);
  }
  return { commands: [...builtins, ...custom.values()], warnings };
}
