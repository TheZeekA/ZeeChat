// The desktop app's enabled MCP servers, started for the terminal session. Configs come from the
// desktop settings and their environment from Credential Manager (`mcp-env:<id>`), read the same
// way as src/stores/mcp.ts but without its migration write. Env values are never logged or shown.

import { listen } from "@tauri-apps/api/event";
import { secrets, toAppError } from "../../../src/engine/ipc";
import { markMcpServerExited, startMcpServer, stopMcpServer } from "../../../src/engine/tools/mcp";
import type { Tool } from "../../../src/engine/tools/types";
import type { McpServerConfig } from "../../../src/engine/types";
import type { LoadedConfig } from "../config/load";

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

const enabledServers = (config: LoadedConfig) => (config.settings.mcpServers ?? []).filter((s) => s.enabled);

/**
 * Starts every enabled server. Their tools are registered in the engine's tool registry (where the
 * session picks them up) and returned. A server that fails is reported as "<name>: <reason>".
 */
export async function startMcp(config: LoadedConfig): Promise<{ tools: Tool[]; errors: string[] }> {
  await listenForExits();
  const results = await Promise.all(
    enabledServers(config).map(async (s) => {
      try {
        return { tools: await startMcpServer({ ...s, env: await loadEnv(s) }) };
      } catch (e) {
        return { error: `${s.name}: ${toAppError(e).message}` };
      }
    }),
  );
  return {
    tools: results.flatMap((r) => r.tools ?? []),
    errors: results.flatMap((r) => (r.error ? [r.error] : [])),
  };
}

/** Stops the servers `startMcp` started (on exit). Never throws. */
export async function stopMcp(config: LoadedConfig): Promise<void> {
  await Promise.all(enabledServers(config).map((s) => stopMcpServer(s.id).catch(() => {})));
}
