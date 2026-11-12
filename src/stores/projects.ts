// Projects as the UI sees them: a Workspace folder plus the chats that work in it. Rust owns the
// folder (create, rename, Recycle Bin); create and rename throw so the inline editors can show why.

import { create } from "zustand";
import { projects } from "../engine/ipc";
import type { Project } from "../engine/types";
import { useConversations } from "./conversations";
import { useWorkspace } from "./workspace";

interface ProjectsState {
  /** Most recently used first. */
  items: Project[];
  loaded: boolean;
  load(): Promise<void>;
  /** Throws with a readable message when the name is refused ("A project named X already exists"). */
  create(name: string): Promise<Project>;
  rename(id: string, name: string): Promise<void>;
  /** Deletes the project, its chats and (to the Recycle Bin) its folder. */
  remove(id: string): Promise<void>;
  recreateFolder(id: string): Promise<void>;
  /** Marks it as just used (moves it to the top). Never throws. */
  touch(id: string): Promise<void>;
  find(id: string | undefined): Project | undefined;
}

const byRecent = (items: Project[]) => [...items].sort((a, b) => b.updatedAt - a.updatedAt);

export const useProjects = create<ProjectsState>((set, get) => {
  const replace = (p: Project) => set({ items: get().items.map((x) => (x.id === p.id ? p : x)) });

  return {
    items: [],
    loaded: false,

    async load() {
      try {
        set({ items: await projects.list(), loaded: true });
      } catch (e) {
        console.error("Failed to load projects", e);
        set({ loaded: true });
      }
    },
    async create(name) {
      const p = await projects.create(name);
      set({ items: [p, ...get().items.filter((x) => x.id !== p.id)] });
      return p;
    },
    async rename(id, name) {
      replace(await projects.rename(id, name));
    },
    async remove(id) {
      await projects.delete(id);
      set({ items: get().items.filter((p) => p.id !== id) });
      // Rust deleted its chats and file rows too; mirror that in memory.
      useConversations.setState((s) => ({ items: s.items.filter((c) => c.projectId !== id) }));
      useWorkspace.setState((s) => ({ files: s.files.filter((f) => f.projectId !== id) }));
    },
    async recreateFolder(id) {
      replace(await projects.recreateFolder(id));
    },
    async touch(id) {
      try {
        await projects.touch(id);
        set({ items: byRecent(get().items.map((p) => (p.id === id ? { ...p, updatedAt: Date.now() } : p))) });
      } catch {
        // ordering only
      }
    },
    find(id) {
      return id ? get().items.find((p) => p.id === id) : undefined;
    },
  };
});
