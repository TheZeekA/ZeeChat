// Runtime status of MCP servers (the configs themselves live in settings.mcpServers).
// Environment values (often tokens) are kept in Credential Manager, never in the settings JSON.

import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { secrets, toAppError } from "../engine/ipc";
import { markMcpServerExited, onMcpServerExit, startMcpServer, stopMcpServer } from "../engine/tools/mcp";
import type { McpToolInfo } from "../engine/tools/types";
import type { McpServerConfig } from "../engine/types";
import { useSettings } from "./settings";

export type McpStatus =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "running"; tools: McpToolInfo[] }
  | { state: "error"; message: string };

interface McpState {
  status: Record<string, McpStatus>;
  start(cfg: McpServerConfig): Promise<void>;
  stop(id: string): Promise<void>;
  /** Starts every enabled server from settings (used at app launch). */
  startEnabled(): Promise<void>;
  addServer(cfg: Omit<McpServerConfig, "id"> & { id?: string }): Promise<McpServerConfig>;
  updateServer(cfg: McpServerConfig): Promise<void>;
  removeServer(id: string): Promise<void>;
}

const newId = () => `mcp_${Math.random().toString(36).slice(2, 10)}`;

export const envSecretKey = (id: string) => `mcp-env:${id}`;

/**
 * Moves `cfg.env` into Credential Manager and returns the config to persist (env emptied,
 * variable names in `envKeys`). An empty env with `envKeys` set means "unchanged" (e.g. the
 * enable switch); an empty env without `envKeys` means the user cleared it.
 */
async function storeEnv(cfg: McpServerConfig): Promise<McpServerConfig> {
  const keys = Object.keys(cfg.env ?? {});
  if (keys.length) {
    await secrets.set(envSecretKey(cfg.id), JSON.stringify(cfg.env));
    return { ...cfg, env: {}, envKeys: keys };
  }
  if (cfg.envKeys?.length) return { ...cfg, env: {} };
  await secrets.delete(envSecretKey(cfg.id)).catch(() => undefined);
  const { envKeys: _drop, ...rest } = cfg;
  return { ...rest, env: {} };
}

/** The full environment for a server: stored secrets plus anything still inline. */
export async function loadMcpEnv(cfg: McpServerConfig): Promise<Record<string, string>> {
  if (!cfg.envKeys?.length) return { ...(cfg.env ?? {}) };
  const raw = await secrets.get(envSecretKey(cfg.id)).catch(() => null);
  let stored: Record<string, string> = {};
  try {
    stored = raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    // unreadable entry: start without it
  }
  return { ...stored, ...(cfg.env ?? {}) };
}

/** Moves env values left in settings by older versions into Credential Manager. */
async function migrateInlineEnv(): Promise<void> {
  const servers = useSettings.getState().settings.mcpServers ?? [];
  if (!servers.some((s) => Object.keys(s.env ?? {}).length)) return;
  const migrated: McpServerConfig[] = [];
  for (const s of servers) {
    if (!Object.keys(s.env ?? {}).length) {
      migrated.push(s);
      continue;
    }
    try {
      migrated.push(await storeEnv({ ...s, env: { ...(await loadMcpEnv(s)), ...s.env } }));
    } catch (e) {
      console.error("Could not move MCP environment to Credential Manager", e);
      migrated.push(s);
    }
  }
  await useSettings.getState().update({ mcpServers: migrated });
}

let exitEventsWired = false;
/** Rust emits `mcp-exited` when a server process dies without being stopped. */
function listenForExits() {
  if (exitEventsWired) return;
  exitEventsWired = true;
  try {
    void listen<{ id: string; message: string }>("mcp-exited", (e) => markMcpServerExited(e.payload.id, e.payload.message)).catch(() => {
      exitEventsWired = false;
    });
  } catch {
    exitEventsWired = false; // not running inside Tauri (tests)
  }
}

export const useMcp = create<McpState>((set, get) => ({
  status: {},

  async start(cfg) {
    set((s) => ({ status: { ...s.status, [cfg.id]: { state: "starting" } } }));
    try {
      const tools = await startMcpServer({ ...cfg, env: await loadMcpEnv(cfg) });
      set((s) => ({ status: { ...s.status, [cfg.id]: { state: "running", tools: tools.map((t) => t.mcpTool ?? { name: t.definition.name, description: "" }) } } }));
    } catch (e) {
      set((s) => ({ status: { ...s.status, [cfg.id]: { state: "error", message: toAppError(e).message } } }));
    }
  },

  async stop(id) {
    await stopMcpServer(id);
    set((s) => ({ status: { ...s.status, [id]: { state: "stopped" } } }));
  },

  async startEnabled() {
    listenForExits();
    await migrateInlineEnv();
    const servers = useSettings.getState().settings.mcpServers ?? [];
    await Promise.all(servers.filter((s) => s.enabled).map((s) => get().start(s)));
  },

  async addServer(partial) {
    const cfg: McpServerConfig = { ...partial, id: partial.id ?? newId() };
    const stored = await storeEnv(cfg);
    const list = [...(useSettings.getState().settings.mcpServers ?? []), stored];
    await useSettings.getState().update({ mcpServers: list });
    if (cfg.enabled) await get().start({ ...stored, env: cfg.env });
    return stored;
  },

  async updateServer(cfg) {
    const stored = await storeEnv(cfg);
    const list = (useSettings.getState().settings.mcpServers ?? []).map((s) => (s.id === cfg.id ? stored : s));
    await useSettings.getState().update({ mcpServers: list });
    if (cfg.enabled) await get().start({ ...stored, env: cfg.env ?? {} });
    else await get().stop(cfg.id);
  },

  async removeServer(id) {
    await get().stop(id);
    await secrets.delete(envSecretKey(id)).catch(() => undefined);
    const list = (useSettings.getState().settings.mcpServers ?? []).filter((s) => s.id !== id);
    await useSettings.getState().update({ mcpServers: list });
    set((s) => {
      const status = { ...s.status };
      delete status[id];
      return { status };
    });
  },
}));

// A server that dies on its own shows its reason instead of "running".
onMcpServerExit((id, message) => {
  useMcp.setState((s) => ({ status: { ...s.status, [id]: { state: "error", message } } }));
});
