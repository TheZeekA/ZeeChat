// Built-in tool registry and the single dispatch point used by the runner.

import type { Settings } from "../types";
import { calculatorTool } from "./calculator";
import { datetimeTool } from "./datetime";
import { fetchUrlTool } from "./fetchUrl";
import type { Tool, ToolContext, ToolRunResult } from "./types";
import { webSearchTool } from "./webSearch";

export type { Tool, ToolContext, ToolRunResult } from "./types";

export const BUILTIN_TOOLS: Tool[] = [webSearchTool, fetchUrlTool, datetimeTool, calculatorTool];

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

function isEnabled(name: string, settings: Settings): boolean {
  const t = settings.tools;
  switch (name) {
    case "web_search":
      return t.webSearch.enabled;
    case "fetch_url":
      return t.fetchUrl.enabled;
    case "get_current_datetime":
      return t.datetime.enabled;
    case "calculator":
      return t.calculator.enabled;
    default:
      return true;
  }
}

export function enabledTools(settings: Settings): Tool[] {
  return allTools().filter((t) => isEnabled(t.definition.name, settings));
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
