// The agent's file tools: read, list, glob, grep (no prompt inside the project folder) and
// edit, write (always ask with a diff). Any path outside the folder asks first, reads included.

import type { Tool } from "../../../src/engine/tools/types";
import type { FileToolDeps } from "./common";
import { createEditTool } from "./edit";
import { createGlobTool } from "./glob";
import { createGrepTool } from "./grep";
import { createListTool } from "./list";
import { createReadTool } from "./read";
import { createWriteTool } from "./write";

export type { FileToolDeps } from "./common";

export function createFileTools(deps: FileToolDeps): Tool[] {
  return [
    createReadTool(deps),
    createListTool(deps),
    createGlobTool(deps),
    createGrepTool(deps),
    createEditTool(deps),
    createWriteTool(deps),
  ];
}
