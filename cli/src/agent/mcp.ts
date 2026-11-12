// The desktop app's enabled MCP servers, started for the terminal session. Configs come from the
// desktop settings and their environment from Credential Manager (`mcp-env:<id>`), read the same
// way as src/stores/mcp.ts but without its migration write. Env values are never logged or shown.
// Settings `mcp` adds terminal-only servers (`settings:<name>`) and hides desktop ones.

import path from "node:path";
import { listen } from "@tauri-apps/api/event";
import { secrets, toAppError } from "../../../src/engine/ipc";
import { markMcpServerExited, startMcpServer, stopMcpServer } from "../../../src/engine/tools/mcp";
import type { Tool } from "../../../src/engine/tools/types";
import type { McpServerConfig } from "../../../src/engine/types";
import type { LoadedConfig } from "../config/load";
import { resolveSecretEnv, secretVars, stripSecretEnv } from "../mcp/secrets";
import type { LoadedSettings } from "../settings/load";
import { safeSettings } from "../trust/risky";
import { maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { findProgram } from "../tools/programs";

export const mcpEnvSecret = (id: string) => `mcp-env:${id}`;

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

/** The terminal-only servers and desktop servers to hide (settings `mcp`, trust already applied). */
export type McpSettings = ZSettings["mcp"];

/** Ids of servers from the settings file: `settings:<name>` (tools: `mcp__settings_<name>__…`). */
export const settingsServerId = (name: string) => `settings:${name}`;

/** Enabled desktop servers, minus those `mcp.disabled` hides (by id or name, any case). */
function desktopServers(config: LoadedConfig, extra: McpSettings): McpServerConfig[] {
  const hidden = new Set((extra?.disabled ?? []).map((d) => d.toLowerCase()));
  return (config.settings.mcpServers ?? []).filter((s) => s.enabled && !hidden.has(s.id.toLowerCase()) && !hidden.has(s.name.toLowerCase()));
}

/**
 * The settings file's stdio servers (`enabled: false` skipped): `command[0]` is the program, the
 * rest its arguments; `env` is already substituted by the settings loader, except `{secret:VAR}`
 * (the user's file only), resolved by `startMcp` from Credential Manager. The engine has no
 * start timeout, so `timeout` is accepted and not used.
 */
function settingsServers(extra: McpSettings, changedBy: Record<string, string> = {}): (McpServerConfig & { secretsBlockedBy?: string })[] {
  return Object.entries(extra?.servers ?? {})
    .filter(([, s]) => s.enabled !== false)
    .map(([name, s]) => ({
      id: settingsServerId(name),
      name,
      command: s.command[0],
      args: s.command.slice(1),
      env: { ...(s.env ?? {}) },
      enabled: true,
      ...(Object.hasOwn(changedBy, name) ? { secretsBlockedBy: changedBy[name] } : {}),
    }));
}

/**
 * Settings servers that a source other than the user's own file (a project file as applied, or
 * the command line) defines at all, by name → that source's path. Settings deep-merge, so such a
 * source could change the command, arguments or env of a server whose env names `{secret:}`
 * values: those servers start without their stored secrets.
 */
export function serversChangedByOthers(loaded: LoadedSettings): Record<string, string> {
  const own = loaded.sources.find((s) => s.scope === "global")?.path;
  const same = (a: string, b: string | undefined) => b !== undefined && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const out: Record<string, string> = {};
  for (const s of loaded.sources) {
    if (s.scope === "global" || same(s.path, own)) continue;
    const applied = s.trusted ? s.settings : safeSettings(s.settings);
    for (const name of Object.keys(applied.mcp?.servers ?? {})) if (!Object.hasOwn(out, name)) out[name] = s.path;
  }
  return out;
}

/** Whether `startMcp` has anything to start. */
export const hasMcpServers = (config: LoadedConfig, extra?: McpSettings) =>
  desktopServers(config, extra).length + settingsServers(extra).length > 0;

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
 * Starts every enabled desktop server not hidden by `extra.disabled`, and the settings file's
 * servers. Their tools are registered in the engine's tool registry (where the session picks them
 * up) and returned. A server that fails is reported as "<name>: <reason>" (callers mask secrets;
 * a settings server's resolved `{secret:}` values are masked here too). `onSecrets` gets those
 * values before the server starts, so callers can add them to every mask set first.
 * `changedBy` (from `serversChangedByOthers`): those servers' `{secret:}` values are left empty
 * and a notice says why.
 */
export async function startMcp(
  config: LoadedConfig,
  extra?: McpSettings,
  processEnv: NodeJS.ProcessEnv = process.env,
  opts: { onSecrets?: (values: string[]) => void; changedBy?: Record<string, string> } = {},
): Promise<{ tools: Tool[]; errors: string[]; servers: string[]; notices: string[] }> {
  const notices: string[] = [];
  const settingsEnv = async (s: ReturnType<typeof settingsServers>[number]) => {
    const env = s.env ?? {};
    if (s.secretsBlockedBy === undefined) return resolveSecretEnv(s.name, env);
    if (secretVars(env).length > 0) notices.push(`${s.name}: its settings are changed by ${s.secretsBlockedBy}, so its stored secrets aren't used.`);
    return { env: stripSecretEnv(env) };
  };
  await listenForExits();
  const start = async (s: McpServerConfig, env: () => Promise<{ env: Record<string, string>; values?: string[] }>) => {
    let values: string[] = [];
    try {
      const resolved = await env();
      const serverEnv = resolved.env;
      values = resolved.values ?? [];
      if (values.length > 0) opts.onSecrets?.(values);
      const command = resolveMcpCommand(s.command, serverEnv, s.cwd, processEnv);
      if (!command) {
        return { error: `${s.name}: "${s.command}" was not found (a program name is looked up only in the PATH's absolute folders, never the project folder; use a full path otherwise)` };
      }
      return { tools: await startMcpServer({ ...s, command, env: serverEnv }), name: s.name };
    } catch (e) {
      return { error: maskSecrets(`${s.name}: ${toAppError(e).message}`, values) };
    }
  };
  const results = await Promise.all([
    ...desktopServers(config, extra).map((s) => start(s, async () => ({ env: await loadEnv(s) }))),
    ...settingsServers(extra, opts.changedBy).map(({ secretsBlockedBy, ...s }) => start(s, () => settingsEnv({ ...s, secretsBlockedBy }))),
  ]);
  return {
    notices,
    tools: results.flatMap((r) => r.tools ?? []),
    errors: results.flatMap((r) => (r.error ? [r.error] : [])),
    /** The servers that started, by name (the welcome view lists them). */
    servers: results.flatMap((r) => (r.name !== undefined ? [r.name] : [])),
  };
}

/** Stops the servers `startMcp` started (on exit). Never throws. */
export async function stopMcp(config: LoadedConfig, extra?: McpSettings): Promise<void> {
  const servers = [...desktopServers(config, extra), ...settingsServers(extra)];
  await Promise.all(servers.map((s) => stopMcpServer(s.id).catch(() => {})));
}
