import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Conversation, Project, WsFile } from "../../engine/types";

vi.mock("../../engine/workspace", () => ({
  workspace: {
    rescan: vi.fn(),
    importFiles: vi.fn(),
    open: vi.fn().mockResolvedValue(undefined),
    reveal: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn(),
    trash: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { listMessages: vi.fn().mockResolvedValue([]), deleteConversation: vi.fn().mockResolvedValue(undefined), updateConversation: vi.fn() },
  projects: { list: vi.fn(), create: vi.fn(), rename: vi.fn(), delete: vi.fn(), recreateFolder: vi.fn(), touch: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
let dropHandler: ((e: { payload: { type: string; paths?: string[] } }) => void) | undefined;
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async (h: typeof dropHandler) => {
      dropHandler = h;
      return () => {
        dropHandler = undefined;
      };
    }),
  }),
}));

import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { projects } from "../../engine/ipc";
import { workspace } from "../../engine/workspace";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { useUi } from "../../stores/ui";
import { useWorkspace } from "../../stores/workspace";
import { ProjectView } from "./ProjectView";

const proj = (extra: Partial<Project> = {}): Project => ({
  id: "p1", name: "Acme", folder: "Acme", createdAt: 1, updatedAt: 1, folderMissing: false, ...extra,
});
const conv = (id: string, title: string, projectId?: string): Conversation => ({
  id, title, createdAt: 1, updatedAt: Date.UTC(2026, 10, 1), providerId: "p", modelId: "m", pinned: false, archived: false, ...(projectId ? { projectId } : {}),
});
const file = (id: string, name: string): WsFile => ({
  id, projectId: "p1", relPath: `Acme/${name}`, name, format: name.split(".").pop()!, size: 10, mtime: 1, extModified: false,
  hasSource: false, conversationId: null, origin: "user", createdAt: 1, updatedAt: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspace.rescan).mockResolvedValue([file("f1", "brief.docx")]);
  useProjects.setState({ items: [proj()], loaded: true });
  vi.mocked(projects.list).mockImplementation(async () => useProjects.getState().items);
  useConversations.setState({
    items: [conv("c1", "Kickoff notes", "p1"), conv("c2", "Budget", "p1"), conv("c3", "Unrelated")],
    loaded: true,
  });
  useWorkspace.setState({ files: [], loading: false });
  useChat.setState({ activeId: null, draft: {} });
  useUi.setState({ view: "project", activeProjectId: "p1", notice: undefined });
});

test("shows the project's chats and files", async () => {
  render(<ProjectView />);
  expect(screen.getByRole("heading", { name: "Acme" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Kickoff notes/ })).toBeInTheDocument();
  expect(screen.queryByText("Unrelated")).not.toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "brief.docx" })).toBeInTheDocument();
  expect(workspace.rescan).toHaveBeenCalledWith({ kind: "project", id: "p1" });
});

test("a project chat can be exported from its row menu", () => {
  const onExport = vi.fn();
  render(<ProjectView onExport={onExport} />);
  fireEvent.click(screen.getAllByRole("button", { name: "More options" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: /export as json/i }));
  expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }), "json");
});

test("New chat starts a draft chat in the project and switches to the chat view", () => {
  render(<ProjectView />);
  fireEvent.click(screen.getByRole("button", { name: /new chat/i }));
  expect(useChat.getState().draft).toEqual({ projectId: "p1" });
  expect(useUi.getState().view).toBe("chat");
});

test("Delete project confirms with the chat count, then deletes it", async () => {
  vi.mocked(projects.delete).mockResolvedValue(undefined);
  render(<ProjectView />);
  fireEvent.click(screen.getByRole("button", { name: /delete project/i }));
  expect(screen.getByText("Delete “Acme”? This removes its 2 chats and moves its folder to the Recycle Bin.")).toBeInTheDocument();
  expect(projects.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
  await waitFor(() => expect(projects.delete).toHaveBeenCalledWith("p1"));
  await waitFor(() => expect(useUi.getState().view).toBe("chat"));
  expect(useProjects.getState().items).toEqual([]);
  expect(useConversations.getState().items.map((c) => c.id)).toEqual(["c3"]);
});

test("a missing folder shows the banner; Recreate folder fixes it", async () => {
  useProjects.setState({ items: [proj({ folderMissing: true })] });
  vi.mocked(projects.recreateFolder).mockResolvedValue(proj());
  render(<ProjectView />);
  expect(screen.getByText(/This project's folder is missing/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /remove project/i })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /recreate folder/i }));
  await waitFor(() => expect(screen.queryByText(/This project's folder is missing/)).not.toBeInTheDocument());
  expect(projects.recreateFolder).toHaveBeenCalledWith("p1");
});

test("Add files imports the picked files and lists them", async () => {
  vi.mocked(openDialog).mockResolvedValue(["C:\\Users\\me\\data.csv"] as never);
  vi.mocked(workspace.importFiles).mockResolvedValue([file("f2", "data.csv")]);
  render(<ProjectView />);
  await screen.findByRole("button", { name: "brief.docx" });
  fireEvent.click(screen.getByRole("button", { name: /add files/i }));
  expect(await screen.findByRole("button", { name: "data.csv" })).toBeInTheDocument();
  expect(openDialog).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
  expect(workspace.importFiles).toHaveBeenCalledWith("p1", ["C:\\Users\\me\\data.csv"]);
});

test("files dropped on the page are imported too", async () => {
  vi.mocked(workspace.importFiles).mockResolvedValue([file("f3", "photo.png")]);
  render(<ProjectView />);
  await waitFor(() => expect(dropHandler).toBeDefined());
  dropHandler!({ payload: { type: "drop", paths: ["D:\\photo.png"] } });
  expect(await screen.findByRole("button", { name: "photo.png" })).toBeInTheDocument();
  expect(workspace.importFiles).toHaveBeenCalledWith("p1", ["D:\\photo.png"]);
});

test("the name is renamed inline", async () => {
  vi.mocked(projects.rename).mockResolvedValue(proj({ name: "Acme Ltd" }));
  render(<ProjectView />);
  fireEvent.click(screen.getByRole("button", { name: /rename project/i }));
  const input = screen.getByLabelText("Project name");
  fireEvent.change(input, { target: { value: "Acme Ltd" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByRole("heading", { name: "Acme Ltd" })).toBeInTheDocument();
  expect(projects.rename).toHaveBeenCalledWith("p1", "Acme Ltd");
});
