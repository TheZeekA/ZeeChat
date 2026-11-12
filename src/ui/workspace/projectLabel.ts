import type { Project, WsFile } from "../../engine/types";

/** Filter key for a file's project: its projectId, or "general" for top-level files (ids are UUIDs). */
export const GENERAL_KEY = "general";
export const projectKey = (file: WsFile): string => file.projectId || GENERAL_KEY;

/**
 * The name of the project a file belongs to, for display. Looked up by projectId; until the project
 * list has loaded (or for a folder the list doesn't know yet) it falls back to the folder name, the
 * first segment of `relPath`.
 */
export function projectLabel(file: WsFile, projects: readonly Project[]): string {
  if (!file.projectId) return "General";
  const known = projects.find((p) => p.id === file.projectId);
  if (known) return known.name;
  return file.relPath.split(/[\\/]/)[0] || "General";
}
