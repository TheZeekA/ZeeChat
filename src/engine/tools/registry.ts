// Built-in tool registry and the single dispatch point used by the runner.

import type { Settings, ToolSelection } from "../types";
import { calculatorTool } from "./calculator";
import { datetimeTool } from "./datetime";
import { fetchUrlTool } from "./fetchUrl";
import type { Tool, ToolContext, ToolRunResult } from "./types";
import { webSearchTool } from "./webSearch";
import { WORKSPACE_TOOLS } from "./workspaceFiles";

export type { Tool, ToolContext, ToolRunResult } from "./types";

export const BUILTIN_TOOLS: Tool[] = [webSearchTool, fetchUrlTool, datetimeTool, calculatorTool, ...WORKSPACE_TOOLS];

const extra = new Map<string, Tool>();

/** Registers a runtime tool (e.g. from an MCP server). Later registrations replace earlier ones. */
export function registerTool(tool: Tool) {
  extra.set(tool.definition.name, tool);
}

export function unregisterTool(name: string) {
  extra.delete(name);
}

export function allTools(): Tool[] {
  return [...BUILTIN_TOOLS, ...extra.values()];
}

export type BuiltinToolKey = "webSearch" | "fetchUrl" | "datetime" | "calculator" | "workspace";

export const BUILTIN_KEYS: Record<string, BuiltinToolKey> = {
  web_search: "webSearch",
  fetch_url: "fetchUrl",
  get_current_datetime: "datetime",
  calculator: "calculator",
  create_file: "workspace",
  edit_file: "workspace",
  read_file: "workspace",
  list_files: "workspace",
};

/** The global defaults as a full selection (MCP servers absent = on). */
export function defaultToolSelection(settings: Settings): Required<Omit<ToolSelection, "mcp">> & { mcp: Record<string, boolean> } {
  const t = settings.tools;
  return {
    webSearch: t.webSearch.enabled,
    fetchUrl: t.fetchUrl.enabled,
    datetime: t.datetime.enabled,
    calculator: t.calculator.enabled,
    workspace: t.workspace.enabled,
    mcp: { ...(t.mcp ?? {}) },
  };
}

/** Whether a built-in key / MCP server is on: the chat's override, else the global default. */
export function isToolOn(settings: Settings, chat: ToolSelection | undefined, key: BuiltinToolKey | { mcp: string }): boolean {
  if (typeof key === "string") return chat?.[key] ?? defaultToolSelection(settings)[key];
  return chat?.mcp?.[key.mcp] ?? settings.tools.mcp?.[key.mcp] ?? true;
}

function isEnabled(tool: Tool, settings: Settings, chat: ToolSelection | undefined, inProject = false): boolean {
  const key = BUILTIN_KEYS[tool.definition.name];
  if (key === "workspace" && inProject && !tool.mcpServerId) return true;
  if (key && !tool.mcpServerId) return isToolOn(settings, chat, key);
  if (tool.mcpServerId) return isToolOn(settings, chat, { mcp: tool.mcpServerId });
  return true;
}

/** The tools sent with a request: global defaults overridden by the chat's own selection. In a project the file tools are always on. */
export function enabledTools(settings: Settings, chat?: ToolSelection, opts?: { inProject?: boolean }): Tool[] {
  return allTools().filter((t) => isEnabled(t, settings, chat, opts?.inProject));
}

export function findTool(name: string): Tool | undefined {
  return allTools().find((t) => t.definition.name === name);
}

/** Runs a specific tool instance (or reports it unknown), never throws. */
export async function executeTool(
  tool: Tool | undefined,
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolRunResult> {
  if (!tool) return { content: `Unknown tool: ${name}`, isError: true };
  try {
    const content = await tool.run(args ?? {}, ctx);
    return { content, isError: /^Error:/.test(content) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { content: `Error: ${msg}`, isError: true };
  }
}

/** Runs a tool from the global registry by name. */
export function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolRunResult> {
  return executeTool(findTool(name), name, args, ctx);
}
