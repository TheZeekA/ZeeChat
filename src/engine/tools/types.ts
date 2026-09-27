import type { Settings, ToolDefinition } from "../types";

export interface ToolContext {
  settings: Settings;
}

export interface Tool {
  definition: ToolDefinition;
  /** Returns the text sent back to the model. Throw, or return a string starting with "Error:", to signal failure. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolRunResult {
  content: string;
  isError: boolean;
}
