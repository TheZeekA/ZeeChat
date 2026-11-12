import { vi } from "vitest";
import type { WsFile } from "../engine/types";

vi.mock("../engine/workspace", () => ({
  workspace: { rescan: vi.fn(), open: vi.fn(), reveal: vi.fn(), rename: vi.fn(), trash: vi.fn() },
}));

import { workspace } from "../engine/workspace";
import { useUi } from "./ui";
import { useWorkspace } from "./workspace";

const f = (id: string, projectId: string | null, name = id): WsFile => ({
  id, projectId, relPath: name, name, format: "md", size: 1, mtime: 1, extModified: false, hasSource: false, origin: "agent", createdAt: 1, updatedAt: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  useUi.setState({ notice: undefined });
  useWorkspace.setState({ files: [f("g1", null), f("p1", "A"), f("q1", "B")], loading: false });
});

test("scoped refresh replaces only that scope", async () => {
  vi.mocked(workspace.rescan).mockResolvedValue([f("p2", "A")]);
  await useWorkspace.getState().refresh({ kind: "project", id: "A" });
  expect(workspace.rescan).toHaveBeenCalledWith({ kind: "project", id: "A" });
  expect(useWorkspace.getState().files.map((x) => x.id).sort()).toEqual(["g1", "p2", "q1"]);
  vi.mocked(workspace.rescan).mockResolvedValue([f("g2", null)]);
  await useWorkspace.getState().refresh({ kind: "general" });
  expect(useWorkspace.getState().files.map((x) => x.id).sort()).toEqual(["g2", "p2", "q1"]);
});

test("unscoped refresh replaces everything", async () => {
  vi.mocked(workspace.rescan).mockResolvedValue([f("z", null)]);
  await useWorkspace.getState().refresh();
  expect(useWorkspace.getState().files.map((x) => x.id)).toEqual(["z"]);
  expect(useWorkspace.getState().loading).toBe(false);
});

test("rename replaces the file; trash removes it", async () => {
  vi.mocked(workspace.rename).mockResolvedValue(f("g1", null, "new.md"));
  await useWorkspace.getState().rename("g1", "new.md");
  expect(useWorkspace.getState().files.find((x) => x.id === "g1")?.name).toBe("new.md");
  await useWorkspace.getState().trash("p1");
  expect(useWorkspace.getState().files.map((x) => x.id)).toEqual(["g1", "q1"]);
});

test("a rejected engine call sets a notice and keeps the files", async () => {
  vi.mocked(workspace.trash).mockRejectedValue(new Error("in use"));
  await useWorkspace.getState().trash("g1");
  expect(useUi.getState().notice).toMatch(/Recycle Bin.*in use/);
  expect(useWorkspace.getState().files).toHaveLength(3);
  vi.mocked(workspace.open).mockRejectedValue({ message: "nope" });
  await useWorkspace.getState().open("g1");
  expect(useUi.getState().notice).toMatch(/open the file: nope/);
  vi.mocked(workspace.rescan).mockRejectedValue(new Error("boom"));
  await useWorkspace.getState().refresh();
  expect(useUi.getState().notice).toMatch(/boom/);
  expect(useWorkspace.getState().loading).toBe(false);
});
