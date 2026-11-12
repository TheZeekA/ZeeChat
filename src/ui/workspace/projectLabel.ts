import type { WsFile } from "../../engine/types";

/**
 * The project a file belongs to, for display and filtering. Until the Projects store exists this is the
 * first path segment of `relPath` (a project's folder name); Task 12 swaps in the real project name.
 */
export function projectLabel(file: WsFile): string {
  if (!file.projectId) return "General";
  const first = file.relPath.split(/[\\/]/)[0];
  return first || "General";
}
