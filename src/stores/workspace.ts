// The Workspace file index as the UI sees it: refreshed from disk (rescan) and mutated through the
// Workspace commands. Rust owns every path check; failures surface as a notice.

import { create } from "zustand";
import { workspace } from "../engine/workspace";
import type { Scope, WsFile } from "../engine/types";
import { useUi } from "./ui";

interface WorkspaceState {
  files: WsFile[];
  loading: boolean;
  refresh(scope?: Scope | null): Promise<void>;
  open(id: string): Promise<void>;
  /** Selects a file in Explorer; with only `projectId`, opens that project folder; neither opens the Workspace root. */
  reveal(id?: string, projectId?: string): Promise<void>;
  /** Copies files (absolute paths) into a project folder and adds them to the list. */
  importFiles(projectId: string, paths: string[]): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  trash(id: string): Promise<void>;
}

const fail = (what: string, e: unknown) =>
  useUi.getState().setNotice(`Couldn't ${what}: ${e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e)}`);

function inScope(f: WsFile, scope: Scope): boolean {
  return scope.kind === "project" ? f.projectId === scope.id : !f.projectId;
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  files: [],
  loading: false,

  async refresh(scope) {
    set({ loading: true });
    try {
      const files = await workspace.rescan(scope ?? null);
      // A scoped rescan only returns that scope; keep the other files as they were.
      set({ files: scope ? [...get().files.filter((f) => !inScope(f, scope)), ...files] : files });
    } catch (e) {
      fail("read the Workspace", e);
    } finally {
      set({ loading: false });
    }
  },
  async open(id) {
    try {
      await workspace.open(id);
    } catch (e) {
      fail("open the file", e);
    }
  },
  async reveal(id, projectId) {
    try {
      await (projectId ? workspace.reveal(id, projectId) : workspace.reveal(id));
    } catch (e) {
      fail("show it in Explorer", e);
    }
  },
  async importFiles(projectId, paths) {
    if (!paths.length) return;
    try {
      const added = await workspace.importFiles(projectId, paths);
      const ids = new Set(added.map((f) => f.id));
      set({ files: [...added, ...get().files.filter((f) => !ids.has(f.id))] });
    } catch (e) {
      fail("add the files", e);
    }
  },
  async rename(id, name) {
    try {
      const updated = await workspace.rename(id, name);
      set({ files: get().files.map((f) => (f.id === id ? updated : f)) });
    } catch (e) {
      fail("rename the file", e);
    }
  },
  async trash(id) {
    try {
      await workspace.trash(id);
      set({ files: get().files.filter((f) => f.id !== id) });
    } catch (e) {
      fail("move the file to the Recycle Bin", e);
    }
  },
}));
