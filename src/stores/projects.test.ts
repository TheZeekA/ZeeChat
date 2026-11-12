import { vi } from "vitest";
import type { Conversation, Project, WsFile } from "../engine/types";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  projects: { list: vi.fn(), create: vi.fn(), rename: vi.fn(), delete: vi.fn(), recreateFolder: vi.fn(), touch: vi.fn() },
}));

import { projects } from "../engine/ipc";
import { useConversations } from "./conversations";
import { useProjects } from "./projects";
import { useWorkspace } from "./workspace";

const proj = (id: string, name: string, updatedAt = 1, extra: Partial<Project> = {}): Project => ({
  id, name, folder: name, createdAt: 1, updatedAt, folderMissing: false, ...extra,
});
const conv = (id: string, projectId?: string): Conversation => ({
  id, title: id, createdAt: 1, updatedAt: 1, providerId: "p", modelId: "m", pinned: false, archived: false, ...(projectId ? { projectId } : {}),
});
const file = (id: string, projectId: string | null): WsFile => ({
  id, projectId, relPath: id, name: id, format: "md", size: 1, mtime: 1, extModified: false, hasSource: false, origin: "user", createdAt: 1, updatedAt: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  useProjects.setState({ items: [], loaded: false });
});

test("load lists the projects", async () => {
  vi.mocked(projects.list).mockResolvedValue([proj("a", "A")]);
  await useProjects.getState().load();
  expect(useProjects.getState()).toMatchObject({ items: [proj("a", "A")], loaded: true });
});

test("create adds the project first and returns it; a refused name throws", async () => {
  useProjects.setState({ items: [proj("a", "A")] });
  vi.mocked(projects.create).mockResolvedValue(proj("b", "B", 5));
  const p = await useProjects.getState().create("B");
  expect(projects.create).toHaveBeenCalledWith("B");
  expect(p.id).toBe("b");
  expect(useProjects.getState().items.map((x) => x.id)).toEqual(["b", "a"]);
  vi.mocked(projects.create).mockRejectedValue(new Error("A project named B already exists"));
  await expect(useProjects.getState().create("B")).rejects.toThrow("A project named B already exists");
});

test("rename and recreateFolder replace the project", async () => {
  useProjects.setState({ items: [proj("a", "A", 1, { folderMissing: true })] });
  vi.mocked(projects.rename).mockResolvedValue(proj("a", "Alpha", 1, { folderMissing: true }));
  await useProjects.getState().rename("a", "Alpha");
  expect(useProjects.getState().items[0].name).toBe("Alpha");
  vi.mocked(projects.recreateFolder).mockResolvedValue(proj("a", "Alpha"));
  await useProjects.getState().recreateFolder("a");
  expect(useProjects.getState().items[0].folderMissing).toBe(false);
});

test("remove drops the project, its chats and its files", async () => {
  useProjects.setState({ items: [proj("a", "A"), proj("b", "B")] });
  useConversations.setState({ items: [conv("c1", "a"), conv("c2"), conv("c3", "b")], loaded: true });
  useWorkspace.setState({ files: [file("f1", "a"), file("f2", null)] });
  vi.mocked(projects.delete).mockResolvedValue(undefined);
  await useProjects.getState().remove("a");
  expect(projects.delete).toHaveBeenCalledWith("a");
  expect(useProjects.getState().items.map((x) => x.id)).toEqual(["b"]);
  expect(useConversations.getState().items.map((c) => c.id)).toEqual(["c2", "c3"]);
  expect(useWorkspace.getState().files.map((f) => f.id)).toEqual(["f2"]);
});

test("touch moves the project to the top", async () => {
  useProjects.setState({ items: [proj("a", "A", 2), proj("b", "B", 1)] });
  vi.mocked(projects.touch).mockResolvedValue(undefined);
  await useProjects.getState().touch("b");
  expect(useProjects.getState().items.map((x) => x.id)).toEqual(["b", "a"]);
});
