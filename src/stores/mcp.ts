// Runtime status of MCP servers (the configs themselves live in settings.mcpServers).

import { create } from "zustand";
import { toAppError } from "../engine/ipc";
import { startMcpServer, stopMcpServer } from "../engine/tools/mcp";
import type { McpServerConfig } from "../engine/types";
import { useSettings } from "./settings";

export type McpStatus =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "running"; tools: number }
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

export const useMcp = create<McpState>((set, get) => ({
  status: {},

  async start(cfg) {
    set((s) => ({ status: { ...s.status, [cfg.id]: { state: "starting" } } }));
    try {
      const tools = await startMcpServer(cfg);
      set((s) => ({ status: { ...s.status, [cfg.id]: { state: "running", tools: tools.length } } }));
    } catch (e) {
      set((s) => ({ status: { ...s.status, [cfg.id]: { state: "error", message: toAppError(e).message } } }));
    }
  },

  async stop(id) {
    await stopMcpServer(id);
    set((s) => ({ status: { ...s.status, [id]: { state: "stopped" } } }));
  },

  async startEnabled() {
    const servers = useSettings.getState().settings.mcpServers ?? [];
    await Promise.all(servers.filter((s) => s.enabled).map((s) => get().start(s)));
  },

  async addServer(partial) {
    const cfg: McpServerConfig = { ...partial, id: partial.id ?? newId() };
    const list = [...(useSettings.getState().settings.mcpServers ?? []), cfg];
    await useSettings.getState().update({ mcpServers: list });
    if (cfg.enabled) await get().start(cfg);
    return cfg;
  },

  async updateServer(cfg) {
    const list = (useSettings.getState().settings.mcpServers ?? []).map((s) => (s.id === cfg.id ? cfg : s));
    await useSettings.getState().update({ mcpServers: list });
    if (cfg.enabled) await get().start(cfg);
    else await get().stop(cfg.id);
  },

  async removeServer(id) {
    await get().stop(id);
    const list = (useSettings.getState().settings.mcpServers ?? []).filter((s) => s.id !== id);
    await useSettings.getState().update({ mcpServers: list });
    set((s) => {
      const status = { ...s.status };
      delete status[id];
      return { status };
    });
  },
}));
