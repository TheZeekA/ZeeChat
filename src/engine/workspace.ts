// Typed wrappers over the Workspace commands (src-tauri/src/workspace.rs). Every path check happens
// in Rust; failures arrive as AppError with a message the model and the user can act on.

import { call } from "./ipc";
import type { Scope, WsFile, WsRead } from "./types";

export type WriteMode = "create" | "overwrite";

export const workspace = {
  /** Absolute path of the Workspace root (recreated if it was deleted). */
  rootPath: () => call<string>("workspace_root_path"),
  /**
   * Writes a file. `create` never overwrites (a taken name gets " (2)"…); `overwrite` replaces an
   * existing file in place. `source` is the Markdown / JSON / SVG the file was rendered from.
   */
  write: (scope: Scope, path: string, dataB64: string, mode: WriteMode, source?: string, conversationId?: string) =>
    call<WsFile>("workspace_write", { scope, path, dataB64, mode, source: source ?? null, conversationId: conversationId ?? null }),
  read: (scope: Scope, path: string) => call<WsRead>("workspace_read", { scope, path }),
  /** The file's raw bytes, base64-encoded. */
  readBytes: (scope: Scope, path: string) => call<string>("workspace_read_bytes", { scope, path }),
  /** `null`: every file; `{kind:"general"}`: top-level files only; a project scope: that project's files. */
  list: (scope: Scope | null) => call<WsFile[]>("workspace_list", { scope }),
  rescan: (scope: Scope | null = null) => call<WsFile[]>("workspace_rescan", { scope }),
  open: (id: string) => call<void>("workspace_open", { id }),
  /** Selects a file in Explorer, or opens a project folder, or (neither given) the Workspace root. */
  reveal: (id?: string, projectId?: string) => call<void>("workspace_reveal", { id: id ?? null, projectId: projectId ?? null }),
  /** Copies files (absolute paths) into a project's folder with unique names; returns their rows. */
  importFiles: (projectId: string, paths: string[]) => call<WsFile[]>("workspace_import", { projectId, paths }),
  rename: (id: string, newName: string) => call<WsFile>("workspace_rename", { id, newName }),
  /** Sends the file to the Recycle Bin. */
  trash: (id: string) => call<void>("workspace_trash", { id }),
};

/** `YYYY-MM-DD HH:MM` in local time: how file times are shown to the model (list_files, project block). */
export function localDateTime(ms: number): string {
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
