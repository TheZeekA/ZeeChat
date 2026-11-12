// The desktop app's enabled MCP servers, started for the terminal session, plus the settings
// file's terminal-only servers (`settings:<name>`); settings `mcp.disabled` hides desktop ones.
// The work is done by `McpControl` (cli/src/mcp/control.ts), which `/mcp` keeps using to control
// servers one by one. Env values are never logged or shown.

import path from "node:path";
import { stopMcpServer } from "../../../src/engine/tools/mcp";
import type { Tool } from "../../../src/engine/tools/types";
import type { LoadedConfig } from "../config/load";
import { McpControl, settingsServerId, type McpControlOptions, type McpSettings } from "../mcp/control";
import type { LoadedSettings } from "../settings/load";
import { safeSettings } from "../trust/risky";

export { mcpEnvSecret, resolveMcpCommand, settingsServerId, type McpSettings } from "../mcp/control";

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
  new McpControl({ config, settings: extra, changedBy: {} }).hasServers();

/**
 * Starts every enabled desktop server not hidden by `extra.disabled`, and the settings file's
 * servers. Their tools are registered in the engine's tool registry (where the session picks them
 * up) and returned. A server that fails is reported as "<name>: <reason>" (callers mask secrets;
 * a settings server's resolved `{secret:}` values are masked here too). `onSecrets` gets those
 * values before the server starts, so callers can add them to every mask set first.
 * `changedBy` (from `serversChangedByOthers`) is required: those servers' `{secret:}` values are
 * left empty and a notice says why; `undefined` treats every server as changed (fail closed).
 * The returned `control` keeps managing the servers (`/mcp`).
 */
export async function startMcp(
  config: LoadedConfig,
  extra: McpSettings,
  processEnv: NodeJS.ProcessEnv,
  opts: Pick<McpControlOptions, "onSecrets" | "changedBy" | "userFile" | "mask">,
): Promise<{ tools: Tool[]; errors: string[]; servers: string[]; notices: string[]; control: McpControl }> {
  const control = new McpControl({ config, settings: extra, processEnv, ...opts });
  return { ...(await control.startAll()), control };
}

/** Stops the servers `startMcp` started (on exit). Never throws. */
export async function stopMcp(config: LoadedConfig, extra?: McpSettings): Promise<void> {
  const hidden = new Set((extra?.disabled ?? []).map((d) => d.toLowerCase()));
  const ids = [
    ...(config.settings.mcpServers ?? []).filter((s) => s.enabled && !hidden.has(s.id.toLowerCase()) && !hidden.has(s.name.toLowerCase())).map((s) => s.id),
    ...Object.keys(extra?.servers ?? {}).map(settingsServerId),
  ];
  await Promise.all(ids.map((id) => stopMcpServer(id).catch(() => {})));
}
