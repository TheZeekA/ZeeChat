import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../../engine/workspace", () => ({ workspace: { open: vi.fn() } }));

import { workspace } from "../../engine/workspace";
import { useUi } from "../../stores/ui";
import { useProjects } from "../../stores/projects";
import { useWorkspace } from "../../stores/workspace";
import type { Part } from "../../engine/types";
import { FileToolCard } from "./FileToolCard";

type ToolCallPart = Extract<Part, { type: "tool_call" }>;

function part(over: Record<string, unknown> = {}, name = "create_file"): ToolCallPart {
  const json = { ok: true, action: "created", fileId: "f1", name: "Report.pdf", relPath: "Report.pdf", project: null, ...over };
  return { type: "tool_call", id: "t1", name, args: {}, status: "done", result: `${JSON.stringify(json)}\nCreated.` } as ToolCallPart;
}

beforeEach(() => {
  vi.mocked(workspace.open).mockReset().mockResolvedValue(undefined);
});

test("shows the file name as a button and the created label", () => {
  render(<FileToolCard part={part()} />);
  expect(screen.getByRole("button", { name: "Report.pdf" })).toBeInTheDocument();
  expect(screen.getByText("Created and saved to Workspace")).toBeInTheDocument();
});

test("a renamed project shows its current name, looked up by the file's projectId", () => {
  useWorkspace.setState({ files: [{ id: "f1", projectId: "p1", relPath: "The Report/Report.pdf", name: "Report.pdf", format: "pdf", size: 1, mtime: 1, extModified: false, hasSource: false, origin: "agent", createdAt: 1, updatedAt: 1 }] });
  useProjects.setState({ items: [{ id: "p1", name: "Q3 Report", folder: "Q3 Report", createdAt: 1, updatedAt: 1, folderMissing: false }], loaded: true });
  render(<FileToolCard part={part({ relPath: "The Report/Report.pdf", project: "The Report" })} />);
  expect(screen.getByText("Saved to project Q3 Report")).toBeInTheDocument();
  useWorkspace.setState({ files: [] });
  useProjects.setState({ items: [] });
});

test("a project file names its project", () => {
  render(<FileToolCard part={part({ relPath: "The Report/Report.pdf", project: "The Report" })} />);
  expect(screen.getByText("Saved to project The Report")).toBeInTheDocument();
});

test("an updated file says so", () => {
  render(<FileToolCard part={part({ action: "updated" }, "edit_file")} />);
  expect(screen.getByText("Updated in Workspace")).toBeInTheDocument();
});

test("a saved copy explains why", () => {
  render(<FileToolCard part={part({ action: "saved_copy" }, "edit_file")} />);
  expect(screen.getByText("Saved as a copy — the original was edited outside ZeeChat")).toBeInTheDocument();
});

test("clicking the name opens the file", () => {
  render(<FileToolCard part={part()} />);
  fireEvent.click(screen.getByRole("button", { name: "Report.pdf" }));
  expect(workspace.open).toHaveBeenCalledWith("f1");
});

test("a deleted file shows that it no longer exists", async () => {
  vi.mocked(workspace.open).mockRejectedValue({ message: "That file no longer exists" });
  render(<FileToolCard part={part()} />);
  fireEvent.click(screen.getByRole("button", { name: "Report.pdf" }));
  expect(await screen.findByText("This file no longer exists")).toBeInTheDocument();
});

test("Show in Workspace opens the Workspace on the file", () => {
  const spy = vi.spyOn(useUi.getState(), "openWorkspace").mockImplementation(() => {});
  render(<FileToolCard part={part()} />);
  fireEvent.click(screen.getByRole("button", { name: "Show in Workspace" }));
  expect(spy).toHaveBeenCalledWith("f1");
  spy.mockRestore();
});

test("an unparseable result falls back to the plain tool card", async () => {
  const p = { ...part(), result: "Error: boom" };
  render(<FileToolCard part={p} />);
  await waitFor(() => expect(screen.getByRole("button", { name: /create_file tool call/ })).toBeInTheDocument());
});
