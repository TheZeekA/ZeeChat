import type { Settings, ToolDefinition } from "../types";

export interface ToolContext {
  settings: Settings;
  /** The turn's abort signal (set by runTurn): long-running tools should stop when it fires. */
  signal?: AbortSignal;
  /** Id of the tool call being run (set by runTurn). */
  callId?: string;
  /** The chat the tool runs in (set by runTurn); file tools are confined to its project, if any. */
  conversation?: { id: string; projectId?: string };
}

export interface McpToolInfo {
  name: string;
  description: string;
}

export interface Tool {
  definition: ToolDefinition;
  /** Set for tools provided by an MCP server (per-chat selection switches a server's tools together). */
  mcpServerId?: string;
  /** For MCP tools: the server's own name and description, for listing in the UI. */
  mcpTool?: McpToolInfo;
  /** A Workspace file tool: in a chat outside a project, reading existing files needs the user's OK. */
  workspaceFiles?: true;
  /** Returns the text sent back to the model. Throw, or return a string starting with "Error:", to signal failure. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolRunResult {
  content: string;
  isError: boolean;
}
