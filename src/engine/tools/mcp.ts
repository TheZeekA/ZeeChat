// Wraps the tools of an MCP server as regular ZeeChat tools named `mcp__<serverId>__<tool>`.

import { mcp, toAppError } from "../ipc";
import type { McpServerConfig } from "../types";
import { registerTool, unregisterTool } from "./registry";
import type { Tool } from "./types";

const PREFIX = "mcp__";
const SEP = "__";
const MAX_NAME = 64;

const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

/** Stable short suffix so two long names that share a prefix do not collide. */
const nameHash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).slice(-6);
};

export function mcpToolName(serverId: string, tool: string): string {
  const full = `${PREFIX}${clean(serverId)}${SEP}${clean(tool)}`;
  if (full.length <= MAX_NAME) return full;
  const suffix = `${SEP}${nameHash(full)}`;
  return `${full.slice(0, MAX_NAME - suffix.length)}${suffix}`;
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

/** Same cap as fetch_url pages: one chatty tool must not flood the context or the chat database. */
export const MAX_MCP_RESULT_CHARS = 30_000;

export function capMcpResult(text: string): string {
  if (text.length <= MAX_MCP_RESULT_CHARS) return text;
  const more = text.length - MAX_MCP_RESULT_CHARS;
  return `${text.slice(0, MAX_MCP_RESULT_CHARS)}\n[truncated: ${more.toLocaleString("en-US")} more characters]`;
}

/** Errors Rust reports once a server's process is gone. */
const SERVER_GONE = /exited before replying|is no longer running/;

type ExitListener = (serverId: string, message: string) => void;
const exitListeners = new Set<ExitListener>();

/** Called when a running server dies on its own (crash, or exit seen by a failed call). */
export function onMcpServerExit(fn: ExitListener): () => void {
  exitListeners.add(fn);
  return () => exitListeners.delete(fn);
}

/** Drops a dead server's tools so the model stops being offered them, and notifies listeners. */
export function markMcpServerExited(serverId: string, message: string): void {
  if (!registered.has(serverId)) return;
  for (const t of registered.get(serverId) ?? []) unregisterTool(t.definition.name);
  registered.delete(serverId);
  for (const fn of exitListeners) fn(serverId, message);
}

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
      mcpTool: { name: realName, description: (d.description ?? "").trim() },
      definition: {
        name: mcpToolName(cfg.id, realName),
        description: `[${cfg.name}] ${d.description || realName}`.slice(0, 1024),
        parameters: d.parameters && typeof d.parameters === "object" ? d.parameters : { type: "object", properties: {} },
      },
      async run(args) {
        let r;
        try {
          r = await mcp.callTool(cfg.id, realName, args ?? {});
        } catch (e) {
          const message = toAppError(e).message;
          if (SERVER_GONE.test(message)) markMcpServerExited(cfg.id, message);
          throw e;
        }
        const content = capMcpResult(r.content);
        return r.isError ? `Error: ${content || "tool failed"}` : content;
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
