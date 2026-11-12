// MCP servers one by one, for the terminal session and `/mcp`: the desktop app's enabled servers
// (configs from the desktop settings, environment from Credential Manager `mcp-env:<id>`, read the
// same way as src/stores/mcp.ts but without its migration write) and the settings file's
// terminal-only servers (`settings:<name>`). Each server can be started, stopped and restarted on
// its own (settings servers only; desktop ones are managed in the desktop app), and turned on/off,
// added and removed in the user's own settings file (never a project file).
//
// Starting: a settings server gets its `timeout` (default 30 s); one that doesn't come up in time is
// marked failed at once (the UI never waits on it) and, if the host answers later, stopped then.
// The host gives up on the handshake itself after 120 s and kills the process. A failure's reason
// is the start error with at most the last 5 lines of the server's stderr, masked.
//
// Tools are registered in (and withdrawn from) the engine's tool registry live; a session takes
// its tool list from the registry when it is created, so a change applies from the next session.
//
// Secrets: a settings server's `{secret:VAR}` env values are read from Credential Manager on every
// (re)start, unless another settings source (project file, command line) defines that server
// (`changedBy`, from `serversChangedByOthers`). Without a `changedBy` map every server counts as
// changed (fail closed), so no restart path can read secrets for a project-changed server.

import { listen } from "@tauri-apps/api/event";
import { secrets, toAppError } from "../../../src/engine/ipc";
import { markMcpServerExited, mcpToolsFor, onMcpServerExit, startMcpServer, stopMcpServer } from "../../../src/engine/tools/mcp";
import type { Tool } from "../../../src/engine/tools/types";
import type { McpServerConfig } from "../../../src/engine/types";
import type { LoadedConfig } from "../config/load";
import { maskSecrets } from "../settings/mask";
import { durationMs, type ZSettings } from "../settings/schema";
import { readUserSetting, setUserSetting } from "../settings/writeSettings";
import { findProgram } from "../tools/programs";
import { resolveSecretEnv, secretVars, stripSecretEnv } from "./secrets";
import path from "node:path";

/** The terminal-only servers and desktop servers to hide (settings `mcp`, trust already applied). */
export type McpSettings = ZSettings["mcp"];
type SettingsServer = NonNullable<NonNullable<McpSettings>["servers"]>[string];

export const mcpEnvSecret = (id: string) => `mcp-env:${id}`;
/** Ids of servers from the settings file: `settings:<name>` (tools: `mcp__settings_<name>__…`). */
export const settingsServerId = (name: string) => `settings:${name}`;

export const DEFAULT_START_TIMEOUT_MS = 30_000;
/** Lines of the server's stderr kept in a failure reason. */
const STDERR_LINES = 5;
const MAX_REASON_LINE = 300;

export type McpOrigin = "desktop" | "settings";
export type McpState = "running" | "failed" | "off" | "starting";
export interface McpStatus {
  name: string;
  origin: McpOrigin;
  state: McpState;
  reason?: string;
  tools: number;
  /** The program and its arguments as configured (masked). */
  command: string;
}

/** A server's environment: stored values from Credential Manager plus anything still inline. */
async function loadEnv(cfg: McpServerConfig): Promise<Record<string, string>> {
  if (!cfg.envKeys?.length) return { ...(cfg.env ?? {}) };
  const raw = await secrets.get(mcpEnvSecret(cfg.id)).catch(() => null);
  let stored: Record<string, string> = {};
  try {
    stored = raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    // unreadable entry: start without it
  }
  return { ...stored, ...(cfg.env ?? {}) };
}

let exitsWired = false;
/** The host emits `mcp-exited` when a server dies on its own; its tools are then withdrawn. */
async function listenForExits(): Promise<void> {
  if (exitsWired) return;
  exitsWired = true;
  try {
    await listen<{ id: string; message: string }>("mcp-exited", (e) => markMcpServerExited(e.payload.id, e.payload.message));
  } catch {
    exitsWired = false;
  }
}

/** Whether settings `mcp.disabled` hides this desktop server (by id or name, any case). */
export const hiddenBy = (disabled: readonly string[] | undefined, s: { id: string; name: string }) =>
  (disabled ?? []).some((d) => d.toLowerCase() === s.id.toLowerCase() || d.toLowerCase() === s.name.toLowerCase());

/** Enabled desktop servers that `mcp.disabled` doesn't hide. */
export const shownDesktopServers = (config: LoadedConfig, settings: McpSettings): McpServerConfig[] =>
  (config.settings.mcpServers ?? []).filter((s) => s.enabled && !hiddenBy(settings?.disabled, s));

/** Whether there is any server to start (no control is created, so nothing is hooked). */
export const anyMcpServerToStart = (config: LoadedConfig, settings: McpSettings): boolean =>
  shownDesktopServers(config, settings).length > 0 || Object.values(settings?.servers ?? {}).some((s) => s.enabled !== false);

/** A settings server name ZeeChat writes (the registry install sanitises to this). */
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** How long a stop may take before ZeeChat moves on (the UI never waits longer on one server). */
export const STOP_TIMEOUT_MS = 5_000;

/**
 * A server's program as an absolute path (ruling R19), or undefined when it is not found. The host
 * starts a name it can't find through `cmd /c`, which looks in the current folder (the project)
 * first, so a name is resolved here against the PATH's absolute folders only (the server's own
 * PATH when its env sets one), with PATHEXT (`npx` → `npx.cmd`). A relative path is taken from
 * the server's `cwd` when that is absolute, never from the project folder.
 */
export function resolveMcpCommand(command: string, serverEnv: Record<string, string>, cwd?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const c = command.trim();
  if (!c) return undefined;
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(c)) return c;
  if (/[\\/]/.test(c)) return cwd && path.win32.isAbsolute(cwd) ? path.resolve(cwd, c) : undefined;
  const ownPath = Object.keys(serverEnv).find((k) => k.toLowerCase() === "path");
  const lookup: NodeJS.ProcessEnv = ownPath ? { ...env, PATH: serverEnv[ownPath] } : env;
  return findProgram(c, lookup);
}

/**
 * The start error with at most its first line and the last 5 lines after it, cleaned. `mask` runs
 * on the whole text first, so a secret is never cut in two by the line cap and left half visible.
 */
export function failureReason(message: string, mask: (text: string) => string = (t) => t): string {
  const lines = mask(message)
    .split(/\r?\n/)
    .map((l) => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trimEnd())
    .filter((l) => l.trim() !== "")
    .map((l) => (l.length > MAX_REASON_LINE ? `${l.slice(0, MAX_REASON_LINE)}…` : l));
  const kept = lines.length <= STDERR_LINES + 1 ? lines : [lines[0], ...lines.slice(-STDERR_LINES)];
  return kept.join("\n") || "unknown error";
}

const secondsText = (ms: number) => `${Math.round(ms) / 1000} s`;

class StartTimeout extends Error {}

interface Entry {
  origin: McpOrigin;
  name: string;
  id: string;
  /** For settings servers: env already substituted except `{secret:}`. */
  server: McpServerConfig;
  /** Settings servers only (desktop servers keep the desktop app's behaviour: the host's limit). */
  timeoutMs?: number;
  /** As written in settings, for the status line. */
  commandText: string;
  state: McpState;
  reason?: string;
  /** Bumped on every start/stop, so a late answer from an older start is recognised. */
  gen: number;
  started: boolean;
}

export interface McpControlOptions {
  config: LoadedConfig;
  /** Settings `mcp` with trust applied. */
  settings: McpSettings;
  /**
   * Servers another settings source defines (`serversChangedByOthers`); their `{secret:}` values
   * are never read. Required: `undefined` means "unknown", and every server is treated as changed.
   */
  changedBy: Record<string, string> | undefined;
  /** The user's own settings file (enable/disable/add/remove write there). */
  userFile?: string;
  /** Deletes `zeechat-cli-mcp:<server>:<VAR>` (remove uses it for the removed server's secrets). */
  deleteSecret?: (server: string, name: string) => Promise<void>;
  processEnv?: NodeJS.ProcessEnv;
  /** Gets a settings server's resolved secret values before it starts (add them to every mask set). */
  onSecrets?: (values: string[]) => void;
  /** Masks the session's known secrets in reasons and commands. */
  mask?: (text: string) => string;
  /** How long one stop may take before moving on (default `STOP_TIMEOUT_MS`). */
  stopTimeoutMs?: number;
}

export class McpControl {
  private readonly entries: Entry[] = [];
  private readonly listeners = new Set<() => void>();
  /** The exit listener, hooked on the first start (so a control that starts nothing holds none). */
  private unhookExit?: () => void;
  /** Notices from starts (a server's secrets not used, and why); each once. */
  readonly notices: string[] = [];
  /** PATH for servers that don't set one (after a winget install); never written to settings. */
  private pathOverride?: string;

  /**
   * Uses `path` as the PATH of every server started from now on whose env sets none (and for
   * finding its program), for this run only: the user's settings file is not changed.
   */
  setPath(path: string): void {
    this.pathOverride = path;
  }

  /** Whether a new settings server can't take this name (set up already, or set by another settings file). */
  nameTaken(name: string): boolean {
    const lower = name.toLowerCase();
    if (this.entries.some((e) => e.name.toLowerCase() === lower)) return true;
    return Object.keys(this.opts.changedBy ?? {}).some((k) => k.toLowerCase() === lower);
  }

  private readonly opts: McpControlOptions;

  constructor(options: McpControlOptions) {
    // A copy: turning servers on and off updates `settings` here, never the caller's object.
    const opts = (this.opts = { ...options });
    const disabled = opts.settings?.disabled;
    for (const s of opts.config.settings.mcpServers ?? []) {
      if (!s.enabled) continue;
      this.entries.push({
        origin: "desktop",
        name: s.name,
        id: s.id,
        server: s,
        commandText: [s.command, ...(s.args ?? [])].join(" "),
        state: "off",
        ...(hiddenBy(disabled, s) ? { reason: "Hidden by mcp.disabled in your settings" } : {}),
        gen: 0,
        started: false,
      });
    }
    for (const [name, s] of Object.entries(opts.settings?.servers ?? {})) this.entries.push(this.settingsEntry(name, s));
  }

  /** Watches for servers exiting on their own (once), and wires the host's exit event. */
  private async hook(): Promise<void> {
    this.unhookExit ??= onMcpServerExit((id, message) => {
      const e = this.entries.find((x) => x.id === id);
      if (!e || e.state !== "running") return;
      e.state = "failed";
      e.reason = failureReason(message, (t) => this.masked(t));
      this.emit();
    });
    await listenForExits();
  }

  /** Stops a server's process and withdraws its tools, waiting at most `stopTimeoutMs`. */
  private async stopBounded(id: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      stopMcpServer(id).catch(() => {}),
      new Promise<void>((r) => {
        timer = setTimeout(r, this.opts.stopTimeoutMs ?? STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private settingsEntry(name: string, s: SettingsServer): Entry {
    const t = s.timeout as number | string | undefined;
    return {
      origin: "settings",
      name,
      id: settingsServerId(name),
      server: { id: settingsServerId(name), name, command: s.command[0], args: s.command.slice(1), env: { ...(s.env ?? {}) }, enabled: true },
      timeoutMs: t === undefined ? DEFAULT_START_TIMEOUT_MS : durationMs(t),
      commandText: s.command.join(" "),
      state: "off",
      ...(s.enabled === false ? { reason: "Turned off in settings" } : {}),
      gen: 0,
      started: false,
    };
  }

  private masked(text: string, values: string[] = []): string {
    const t = maskSecrets(text, values);
    return this.opts.mask ? this.opts.mask(t) : t;
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  /** Called after every change of state; returns the unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  list(): McpStatus[] {
    return this.entries.map((e) => ({
      name: e.name,
      origin: e.origin,
      state: e.state,
      ...(e.reason !== undefined ? { reason: e.reason } : {}),
      tools: e.state === "running" ? mcpToolsFor(e.id).length : 0,
      command: this.masked(e.commandText),
    }));
  }

  /** Every running server's tools (as registered). */
  tools(): Tool[] {
    return this.entries.filter((e) => e.state === "running").flatMap((e) => mcpToolsFor(e.id));
  }

  /** By name: a settings server's exact name first, then any server's name in any case. */
  private find(name: string): Entry {
    const lower = name.toLowerCase();
    const e = this.entries.find((x) => x.origin === "settings" && x.name === name) ?? this.entries.find((x) => x.name.toLowerCase() === lower);
    if (!e) throw new Error(`No MCP server named "${name}".`);
    return e;
  }

  private settingsOnly(name: string): Entry {
    const e = this.find(name);
    if (e.origin === "desktop") throw new Error(`${e.name} is a desktop server: manage it in the desktop app.`);
    return e;
  }

  /** Whether `startAll` would start anything. */
  hasServers(): boolean {
    return this.entries.some((e) => this.wanted(e));
  }

  private wanted(e: Entry): boolean {
    if (e.origin === "desktop") return !hiddenBy(this.opts.settings?.disabled, e);
    return this.opts.settings?.servers?.[e.name]?.enabled !== false;
  }

  /**
   * Starts every server that is on. Returns the tools, "<name>: <reason>" for each failure, the
   * names that started, and notices.
   */
  async startAll(): Promise<{ tools: Tool[]; errors: string[]; servers: string[]; notices: string[] }> {
    await this.hook();
    const results = await Promise.all(this.entries.filter((e) => this.wanted(e)).map(async (e) => ({ e, error: await this.run(e) })));
    return {
      tools: results.flatMap((r) => (r.error === undefined && r.e.state === "running" ? mcpToolsFor(r.e.id) : [])),
      errors: results.flatMap((r) => (r.error !== undefined ? [r.error] : [])),
      servers: results.flatMap((r) => (r.error === undefined && r.e.state === "running" ? [r.e.name] : [])),
      notices: [...this.notices],
    };
  }

  /** Starts (or restarts) a settings server. Resolves once it runs or has failed. */
  async start(name: string): Promise<McpStatus> {
    const e = this.settingsOnly(name);
    await this.hook();
    await this.run(e);
    return this.status(e);
  }

  restart(name: string): Promise<McpStatus> {
    return this.start(name);
  }

  /** Stops a settings server and withdraws its tools. */
  async stop(name: string): Promise<McpStatus> {
    const e = this.settingsOnly(name);
    await this.halt(e, "Stopped");
    return this.status(e);
  }

  private status(e: Entry): McpStatus {
    return this.list()[this.entries.indexOf(e)];
  }

  private async halt(e: Entry, reason: string): Promise<void> {
    e.gen++;
    e.state = "off";
    e.reason = reason;
    this.emit();
    await this.stopBounded(e.id);
  }

  /** Who else changes this settings server (undefined: nobody); fails closed without a map. */
  private blockedBy(name: string): string | undefined {
    const changed = this.opts.changedBy;
    if (changed === undefined) return "a settings source other than your own file";
    return Object.hasOwn(changed, name) ? changed[name] : undefined;
  }

  private async envFor(e: Entry): Promise<{ env: Record<string, string>; values?: string[] }> {
    if (e.origin === "desktop") return { env: await loadEnv(e.server) };
    const env = e.server.env ?? {};
    const by = this.blockedBy(e.name);
    if (by === undefined) return resolveSecretEnv(e.name, env);
    if (secretVars(env).length > 0) {
      const notice = `${e.name}: its settings are changed by ${by}, so its stored secrets aren't used.`;
      if (!this.notices.includes(notice)) this.notices.push(notice);
    }
    return { env: stripSecretEnv(env) };
  }

  /** One start attempt; returns "<name>: <reason>" when it failed (or undefined). */
  private async run(e: Entry): Promise<string | undefined> {
    const gen = ++e.gen;
    const wasStarted = e.started;
    e.state = "starting";
    delete e.reason;
    this.emit();
    if (wasStarted) await this.stopBounded(e.id);
    if (gen !== e.gen) return undefined;
    let values: string[] = [];
    const fail = (message: string) => {
      if (gen !== e.gen) return undefined;
      e.state = "failed";
      e.reason = failureReason(message, (t) => this.masked(t, values));
      this.emit();
      // One line for notices; the multi-line reason stays in the status.
      return `${e.name}: ${e.reason.split("\n").join(" | ")}`;
    };
    try {
      const resolved = await this.envFor(e);
      // A PATH re-read after a winget install (setPath) reaches a server that doesn't set its own.
      if (this.pathOverride !== undefined && !Object.keys(resolved.env).some((k) => k.toLowerCase() === "path")) {
        resolved.env = { ...resolved.env, PATH: this.pathOverride };
      }
      values = resolved.values ?? [];
      if (values.length > 0) this.opts.onSecrets?.(values);
      if (gen !== e.gen) return undefined;
      const command = resolveMcpCommand(e.server.command, resolved.env, e.server.cwd, this.opts.processEnv ?? process.env);
      if (!command) {
        return fail(`"${e.server.command}" was not found (a program name is looked up only in the PATH's absolute folders, never the project folder; use a full path otherwise)`);
      }
      e.started = true;
      const starting = startMcpServer({ ...e.server, command, env: resolved.env });
      // An answer for an attempt that is no longer current (timed out, stopped, superseded) is
      // stopped unless a newer attempt is running or starting under the same id.
      const stale = () => gen !== e.gen || e.state !== "starting";
      void starting.then(
        () => {
          if (stale() && e.state !== "running" && e.state !== "starting") void stopMcpServer(e.id).catch(() => {});
        },
        () => {},
      );
      await withTimeout(starting, e.timeoutMs);
      if (stale()) return undefined;
      e.state = "running";
      this.emit();
      return undefined;
    } catch (err) {
      if (err instanceof StartTimeout) return fail(`didn't start within ${secondsText(e.timeoutMs ?? 0)} (its "timeout" setting; default ${secondsText(DEFAULT_START_TIMEOUT_MS)})`);
      return fail(toAppError(err).message);
    }
  }

  // ---- the user's settings file ----

  private file(): string {
    if (!this.opts.userFile) throw new Error("No settings file to write to.");
    return this.opts.userFile;
  }

  /** The name the user's own file uses for this settings server, or an error naming the other file. */
  private async ownServer(e: Entry): Promise<Record<string, unknown>> {
    const mine = await readUserSetting(this.file(), ["mcp", "servers", e.name]);
    if (mine === undefined || mine === null || typeof mine !== "object") {
      const by = this.opts.changedBy?.[e.name];
      throw new Error(`${e.name} isn't in your settings file${by ? ` (it comes from ${by})` : ""}; change it there.`);
    }
    return mine as Record<string, unknown>;
  }

  /** Adds a settings server to the user's file (listed as off; start it with `start`). */
  async add(name: string, server: { command: string[]; env?: Record<string, string>; timeout?: string | number; enabled?: boolean }): Promise<void> {
    if (!SERVER_NAME.test(name)) throw new Error(`"${name.slice(0, 80)}" can't be a server name (letters, digits, - and _, up to 64).`);
    if (!Array.isArray(server.command) || server.command.length === 0 || !server.command.every((c) => typeof c === "string") || server.command[0].trim() === "") {
      throw new Error(`${name}: the command must be a program followed by its arguments.`);
    }
    if (server.env !== undefined && (typeof server.env !== "object" || Object.values(server.env).some((v) => typeof v !== "string"))) {
      throw new Error(`${name}: every env value must be text.`);
    }
    const by = this.blockedBy(name);
    if (by !== undefined) throw new Error(`${name} is also set by ${by}, which would change it; pick another name.`);
    if (this.entries.some((e) => e.origin === "settings" && e.name.toLowerCase() === name.toLowerCase())) throw new Error(`An MCP server named "${name}" is already set up.`);
    if ((await readUserSetting(this.file(), ["mcp", "servers", name])) !== undefined) throw new Error(`An MCP server named "${name}" is already in your settings file.`);
    await setUserSetting(this.file(), ["mcp", "servers", name], server);
    this.entries.push(this.settingsEntry(name, server as SettingsServer));
    this.emit();
  }

  /**
   * Replaces a settings server's command in the user's file (env and everything else kept; "Update
   * to <version>"). Takes effect at its next (re)start.
   */
  async setCommand(name: string, command: string[]): Promise<void> {
    const e = this.settingsOnly(name);
    if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === "string") || command[0].trim() === "") {
      throw new Error(`${e.name}: the command must be a program followed by its arguments.`);
    }
    await this.ownServer(e);
    await setUserSetting(this.file(), ["mcp", "servers", e.name, "command"], command);
    e.server = { ...e.server, command: command[0], args: command.slice(1) };
    e.commandText = command.join(" ");
    this.emit();
  }

  /**
   * Removes a settings server from the user's file, then (best effort) deletes the Credential
   * Manager entries its `{secret:}` env values named, then stops it.
   */
  async remove(name: string): Promise<void> {
    const e = this.settingsOnly(name);
    const mine = await this.ownServer(e);
    await setUserSetting(this.file(), ["mcp", "servers", e.name], undefined);
    const env = mine.env && typeof mine.env === "object" ? Object.fromEntries(Object.entries(mine.env).filter((x): x is [string, string] => typeof x[1] === "string")) : undefined;
    const del = this.opts.deleteSecret;
    if (del) for (const v of secretVars(env)) await Promise.resolve().then(() => del(e.name, v)).catch(() => {});
    await this.halt(e, "Removed");
    this.entries.splice(this.entries.indexOf(e), 1);
    this.emit();
  }

  /** Turns a server off in the user's file and stops it (desktop: added to `mcp.disabled`). */
  async disable(name: string): Promise<void> {
    const e = this.find(name);
    if (e.origin === "settings") {
      await this.ownServer(e);
      await setUserSetting(this.file(), ["mcp", "servers", e.name, "enabled"], false);
      this.setEnabled(e, false);
    } else {
      const list = await this.userDisabled();
      if (!hiddenBy(list, e)) await setUserSetting(this.file(), ["mcp", "disabled"], [...list, e.name]);
      this.setDisabled([...(this.opts.settings?.disabled ?? []), e.name]);
    }
    await this.halt(e, e.origin === "settings" ? "Turned off in settings" : "Hidden by mcp.disabled in your settings");
  }

  /** Turns a server on in the user's file and starts it. */
  async enable(name: string): Promise<McpStatus> {
    const e = this.find(name);
    if (e.origin === "settings") {
      await this.ownServer(e);
      await setUserSetting(this.file(), ["mcp", "servers", e.name, "enabled"], undefined);
      this.setEnabled(e, true);
    } else {
      const list = await this.userDisabled();
      const others = (this.opts.settings?.disabled ?? []).filter((d) => hiddenBy([d], e) && !list.some((x) => x.toLowerCase() === d.toLowerCase()));
      if (others.length > 0) throw new Error(`${e.name} is hidden by mcp.disabled in another settings file; change it there.`);
      const kept = list.filter((d) => !hiddenBy([d], e));
      await setUserSetting(this.file(), ["mcp", "disabled"], kept.length > 0 ? kept : undefined);
      this.setDisabled((this.opts.settings?.disabled ?? []).filter((d) => !hiddenBy([d], e)));
    }
    await this.hook();
    await this.run(e);
    return this.status(e);
  }

  private async userDisabled(): Promise<string[]> {
    const v = await readUserSetting(this.file(), ["mcp", "disabled"]);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }

  private setDisabled(list: string[]): void {
    this.opts.settings = { ...(this.opts.settings ?? {}), disabled: list };
  }

  private setEnabled(e: Entry, on: boolean): void {
    const servers = { ...(this.opts.settings?.servers ?? {}) };
    const s = servers[e.name];
    if (s) servers[e.name] = { ...s, enabled: on };
    this.opts.settings = { ...(this.opts.settings ?? {}), servers };
  }

  /**
   * Stops every server this control knows, including ones added since it was created (on exit).
   * Each stop is bounded by `stopTimeoutMs`. Never throws.
   */
  async stopAll(): Promise<void> {
    await Promise.all(
      this.entries.map(async (e) => {
        e.gen++;
        e.state = "off";
        await this.stopBounded(e.id);
      }),
    );
    this.emit();
  }

  dispose(): void {
    this.unhookExit?.();
    this.unhookExit = undefined;
    this.listeners.clear();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StartTimeout()), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
