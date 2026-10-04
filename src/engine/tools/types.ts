import type { Settings, ToolDefinition } from "../types";

export interface ToolContext {
  settings: Settings;
}

export interface Tool {
  definition: ToolDefinition;
  /** Set for tools provided by an MCP server (per-chat selection switches a server's tools together). */
  mcpServerId?: string;
  /** Returns the text sent back to the model. Throw, or return a string starting with "Error:", to signal failure. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolRunResult {
  content: string;
  isError: boolean;
}
