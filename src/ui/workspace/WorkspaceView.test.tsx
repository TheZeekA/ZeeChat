import { vi } from "vitest";
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import type { WsFile } from "../../engine/types";

vi.mock("../../engine/workspace", () => ({
  workspace: {
    rescan: vi.fn(),
    open: vi.fn().mockResolvedValue(undefined),
    reveal: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn(),
    trash: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  projects: { list: vi.fn(async () => (await import("../../stores/projects")).useProjects.getState().items) },
}));

import { workspace } from "../../engine/workspace";
import { projects } from "../../engine/ipc";
import { useChat } from "../../stores/chat";
import { useUi } from "../../stores/ui";
import { useWorkspace } from "../../stores/workspace";
import { useProjects } from "../../stores/projects";
import { WorkspaceView } from "./WorkspaceView";
import { Sidebar } from "../layout/Sidebar";
import { useViewSync } from "../useViewSync";

const file = (id: string, name: string, mtime: number, extra: Partial<WsFile> = {}): WsFile => ({
  id,
  projectId: null,
  relPath: name,
  name,
  format: name.split(".").pop()!,
  size: 2048,
  mtime,
  extModified: false,
  hasSource: false,
  conversationId: null,
  origin: "agent",
  createdAt: mtime,
  updatedAt: mtime,
  ...extra,
});

const FILES = [
  file("a", "report.pdf", 3000),
  file("b", "budget.xlsx", 2000, { projectId: "p1", relPath: "Acme/budget.xlsx", conversationId: "c9" }),
  file("c", "notes.md", 1000),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspace.rescan).mockResolvedValue(FILES);
  useWorkspace.setState({ files: [], loading: false });
  // the project was renamed: its folder is still "Acme" in relPath, its name is not
  useProjects.setState({ items: [{ id: "p1", name: "Acme Ltd", folder: "Acme", createdAt: 1, updatedAt: 1, folderMissing: false }], loaded: true });
  useUi.setState({ view: "workspace", highlightFileId: undefined, notice: undefined });
});

const names = () => screen.getAllByRole("button", { name: /^(?!Options).*\.(pdf|xlsx|md)$/ }).map((b) => b.textContent);

test("rescans on mount and lists rows, newest first", async () => {
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  expect(workspace.rescan).toHaveBeenCalledTimes(1);
  // the rescan may have found new project folders
  await waitFor(() => expect(projects.list).toHaveBeenCalled());
  expect(names()).toEqual(["report.pdf", "budget.xlsx", "notes.md"]);
  expect(screen.getAllByText("Acme Ltd")).toHaveLength(2); // filter option + row (the project's name, not its folder)
  expect(screen.getAllByText("General")).toHaveLength(3);
});

test("shows the empty state", async () => {
  vi.mocked(workspace.rescan).mockResolvedValue([]);
  render(<WorkspaceView />);
  expect(await screen.findByText(/Files your agents create will appear here/)).toBeInTheDocument();
});

test("search filters by name; sort by name reorders", async () => {
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  fireEvent.change(screen.getByLabelText("Search files"), { target: { value: "BUD" } });
  expect(names()).toEqual(["budget.xlsx"]);
  fireEvent.change(screen.getByLabelText("Search files"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "name" } });
  expect(names()).toEqual(["budget.xlsx", "notes.md", "report.pdf"]);
});

test("project and type filters", async () => {
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  fireEvent.change(screen.getByLabelText("Filter by project"), { target: { value: "p1" } });
  expect(names()).toEqual(["budget.xlsx"]);
  fireEvent.change(screen.getByLabelText("Filter by project"), { target: { value: "general" } });
  expect(names()).toEqual(["report.pdf", "notes.md"]);
  fireEvent.change(screen.getByLabelText("Filter by type"), { target: { value: "md" } });
  expect(names()).toEqual(["notes.md"]);
});

test("clicking a row opens the file; Open folder reveals the root", async () => {
  render(<WorkspaceView />);
  fireEvent.click(await screen.findByRole("button", { name: "report.pdf" }));
  expect(workspace.open).toHaveBeenCalledWith("a");
  fireEvent.click(screen.getByRole("button", { name: /open folder/i }));
  expect(workspace.reveal).toHaveBeenCalledWith(undefined);
});

test("Delete confirms, then trashes and removes the row", async () => {
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  fireEvent.click(screen.getByRole("button", { name: "Options for report.pdf" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /delete/i }));
  expect(await screen.findByText("Move to Recycle Bin?")).toBeInTheDocument();
  expect(workspace.trash).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
  await waitFor(() => expect(workspace.trash).toHaveBeenCalledWith("a"));
  await waitFor(() => expect(screen.queryByText("report.pdf")).not.toBeInTheDocument());
});

test("Go to chat only shows for files made in a chat", async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  const spy = vi.spyOn(useChat.getState(), "open").mockImplementation(open);
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  fireEvent.click(screen.getByRole("button", { name: "Options for report.pdf" }));
  expect(screen.queryByRole("menuitem", { name: /go to chat/i })).not.toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Options for budget.xlsx" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /go to chat/i }));
  expect(open).toHaveBeenCalledWith("c9");
  spy.mockRestore();
});

test("Go to chat returns to the chat even when that chat is already the active one", async () => {
  useChat.setState({ activeId: "c9" });
  useUi.setState({ view: "workspace" });
  const spy = vi.spyOn(useChat.getState(), "open").mockResolvedValue(undefined);
  render(<WorkspaceView />);
  await screen.findByText("budget.xlsx");
  fireEvent.click(screen.getByRole("button", { name: "Options for budget.xlsx" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /go to chat/i }));
  expect(useUi.getState().view).toBe("chat");
  expect(spy).toHaveBeenCalledWith("c9");
  spy.mockRestore();
});

test("clicking the size cell opens the file; the menu button does not", async () => {
  render(<WorkspaceView />);
  await screen.findByText("report.pdf");
  fireEvent.click(screen.getAllByText("2 KB")[0]);
  expect(workspace.open).toHaveBeenCalledWith("a");
  vi.mocked(workspace.open).mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Options for report.pdf" }));
  expect(workspace.open).not.toHaveBeenCalled();
});

async function startRename() {
  vi.mocked(workspace.rename).mockResolvedValue(file("c", "ideas.md", 1000));
  render(<WorkspaceView />);
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Options for notes.md" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /rename/i }));
  const input = screen.getByLabelText("File name");
  fireEvent.change(input, { target: { value: "ideas.md" } });
  return input;
}

test("Enter then blur renames exactly once", async () => {
  const input = await startRename();
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.blur(input);
  expect(workspace.rename).toHaveBeenCalledTimes(1);
});

test("Escape then blur does not rename", async () => {
  const input = await startRename();
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.blur(input);
  expect(workspace.rename).not.toHaveBeenCalled();
});

test("rename commits through the store", async () => {
  vi.mocked(workspace.rename).mockResolvedValue(file("c", "ideas.md", 1000));
  render(<WorkspaceView />);
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Options for notes.md" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /rename/i }));
  const input = screen.getByLabelText("File name");
  fireEvent.change(input, { target: { value: "ideas.md" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("ideas.md");
  expect(workspace.rename).toHaveBeenCalledWith("c", "ideas.md");
});

test("highlightFileId highlights its row", async () => {
  useUi.setState({ highlightFileId: "b" });
  render(<WorkspaceView />);
  const row = (await screen.findByText("budget.xlsx")).closest("li")!;
  expect(row).toHaveAttribute("data-highlight", "true");
  expect(within(screen.getByRole("list")).getAllByRole("listitem").filter((li) => li.dataset.highlight)).toHaveLength(1);
});

function Harness() {
  useViewSync();
  return <Sidebar />;
}

test("Workspace sidebar item switches the view; opening a chat returns to chat", async () => {
  useUi.setState({ view: "chat", sidebarOpen: true });
  render(<Harness />);
  const item = screen.getByRole("button", { name: "Workspace" });
  expect(item).not.toHaveAttribute("aria-current");
  fireEvent.click(item);
  expect(useUi.getState().view).toBe("workspace");
  expect(item).toHaveAttribute("aria-current", "page");
  useChat.setState({ activeId: "other" });
  expect(useUi.getState().view).toBe("chat");
});
