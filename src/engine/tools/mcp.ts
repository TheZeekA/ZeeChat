// Wraps the tools of an MCP server as regular ZeeChat tools named `mcp__<serverId>__<tool>`.

import { mcp } from "../ipc";
import type { McpServerConfig } from "../types";
import { registerTool, unregisterTool } from "./registry";
import type { Tool } from "./types";

const PREFIX = "mcp__";
const SEP = "__";
const MAX_NAME = 64;

const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

export function mcpToolName(serverId: string, tool: string): string {
  const full = `${PREFIX}${clean(serverId)}${SEP}${clean(tool)}`;
  return full.length <= MAX_NAME ? full : full.slice(0, MAX_NAME);
}

export function splitMcpToolName(name: string): { serverId: string; tool: string } | null {
  if (!name.startsWith(PREFIX)) return null;
  const rest = name.slice(PREFIX.length);
  const idx = rest.indexOf(SEP);
  if (idx === -1) return null;
  return { serverId: rest.slice(0, idx), tool: rest.slice(idx + SEP.length) };
}

/** Human-friendly label for tool cards: "Filesystem › read_file". */
export function mcpToolLabel(name: string, servers: McpServerConfig[] = []): string | null {
  const parts = splitMcpToolName(name);
  if (!parts) return null;
  const server = servers.find((s) => clean(s.id) === parts.serverId);
  return `${server?.name ?? parts.serverId} › ${parts.tool}`;
}

const registered = new Map<string, Tool[]>();

export function mcpToolsFor(serverId: string): Tool[] {
  return registered.get(serverId) ?? [];
}

/** Starts (or restarts) the server through Rust and registers its tools. Returns the tools. */
export async function startMcpServer(cfg: McpServerConfig): Promise<Tool[]> {
  await stopMcpServer(cfg.id, false);
  const defs = await mcp.start({ id: cfg.id, name: cfg.name, command: cfg.command, args: cfg.args, env: cfg.env, cwd: cfg.cwd });
  const tools: Tool[] = defs.map((d) => {
    const realName = d.name;
    return {
      mcpServerId: cfg.id,
      definition: {
        name: mcpToolName(cfg.id, realName),
        description: `[${cfg.name}] ${d.description || realName}`.slice(0, 1024),
        parameters: d.parameters && typeof d.parameters === "object" ? d.parameters : { type: "object", properties: {} },
      },
      async run(args) {
        const r = await mcp.callTool(cfg.id, realName, args ?? {});
        return r.isError ? `Error: ${r.content || "tool failed"}` : r.content;
      },
    };
  });
  for (const t of tools) registerTool(t);
  registered.set(cfg.id, tools);
  return tools;
}

export async function stopMcpServer(serverId: string, stopProcess = true): Promise<void> {
  for (const t of registered.get(serverId) ?? []) unregisterTool(t.definition.name);
  registered.delete(serverId);
  if (stopProcess) {
    try {
      await mcp.stop(serverId);
    } catch {
      // already stopped / not running
    }
  }
}
