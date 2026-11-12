import { vi } from "vitest";
import { act, render, screen, fireEvent, within } from "@testing-library/react";
import type { Conversation } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: {
    listMessages: vi.fn().mockResolvedValue([]),
    updateConversation: vi.fn().mockResolvedValue(undefined),
    deleteConversation: vi.fn().mockResolvedValue(undefined),
  },
  projects: { create: vi.fn(), list: vi.fn().mockResolvedValue([]) },
}));

import { Sidebar } from "./Sidebar";
import { useConversations } from "../../stores/conversations";
import { useChat } from "../../stores/chat";
import { useUi } from "../../stores/ui";
import { useProjects } from "../../stores/projects";
import { projects } from "../../engine/ipc";

const conv = (id: string, title: string, updatedAt: number, pinned = false): Conversation => ({
  id,
  title,
  createdAt: updatedAt,
  updatedAt,
  providerId: "p",
  modelId: "m",
  pinned,
  archived: false,
});

beforeEach(() => {
  const now = Date.now();
  useConversations.setState({
    items: [conv("c1", "Rust lifetimes", now - 1000, true), conv("c2", "Trip planning", now - 2000), conv("c3", "Old chat", now - 40 * 86400000)],
    loaded: true,
  });
  useChat.setState({ activeId: "c2", messages: [], streaming: false });
  useUi.setState({ sidebarOpen: true, settingsOpen: false, searchOpen: false });
});

test("renders group labels and conversation titles, marking the active one", () => {
  render(<Sidebar />);
  expect(screen.getByText("Pinned")).toBeInTheDocument();
  expect(screen.getByText("Today")).toBeInTheDocument();
  expect(screen.getByText("Rust lifetimes")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Trip planning/ })).toHaveAttribute("aria-current", "page");
});

test("clicking an item opens it; New chat clears the active chat", async () => {
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: /Rust lifetimes/ }));
  expect(useChat.getState().activeId).toBe("c1");
  fireEvent.click(screen.getByRole("button", { name: /new chat/i }));
  expect(useChat.getState().activeId).toBeNull();
});

test("item menu offers Rename, Pin, Archive, Delete and Delete removes the chat", async () => {
  render(<Sidebar />);
  const item = screen.getByRole("button", { name: /Trip planning/ }).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: /more options/i }));
  expect(screen.getByRole("menuitem", { name: /rename/i })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: /^pin/i })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: /archive/i })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("menuitem", { name: /delete/i }));
  // confirmation step
  fireEvent.click(await screen.findByRole("button", { name: /^delete$/i }));
  await vi.waitFor(() => expect(useConversations.getState().items.find((c) => c.id === "c2")).toBeUndefined());
});

test("Rename turns the title into an input and Enter commits it", async () => {
  render(<Sidebar />);
  const item = screen.getByRole("button", { name: /Old chat/ }).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: /more options/i }));
  fireEvent.click(screen.getByRole("menuitem", { name: /rename/i }));
  const input = await screen.findByDisplayValue("Old chat");
  fireEvent.change(input, { target: { value: "Renamed chat" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await vi.waitFor(() => expect(useConversations.getState().find("c3")?.title).toBe("Renamed chat"));
});

test("settings button opens the settings modal state", () => {
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: /settings/i }));
  expect(useUi.getState().settingsOpen).toBe(true);
});

test("archived chats are listed under an Archived section and can be unarchived", async () => {
  const now = Date.now();
  useConversations.setState({
    items: [conv("c1", "Live chat", now - 1000), { ...conv("c9", "Old archived", now - 5000), archived: true }],
    loaded: true,
  });
  render(<Sidebar />);
  expect(screen.queryByRole("button", { name: /Old archived/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /archived \(1\)/i }));
  const item = screen.getByRole("button", { name: /Old archived/ }).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: /more options/i }));
  fireEvent.click(screen.getByRole("menuitem", { name: /unarchive/i }));
  await vi.waitFor(() => expect(useConversations.getState().find("c9")?.archived).toBe(false));
});

describe("projects", () => {
  const project = (id: string, name: string) => ({ id, name, folder: name, createdAt: 1, updatedAt: 1, folderMissing: false });

  beforeEach(() => {
    localStorage.removeItem("zeechat.projectsOpen");
    useProjects.setState({ items: [project("p1", "Acme")], loaded: true });
    useUi.setState({ view: "chat", activeProjectId: undefined });
  });

  test("project chats don't appear in the chat history or the archived section", () => {
    const now = Date.now();
    useConversations.setState({
      items: [
        conv("c1", "General chat", now - 1000),
        { ...conv("c2", "Project chat", now - 500), projectId: "p1" },
        { ...conv("c3", "Archived project chat", now - 500), projectId: "p1", archived: true },
      ],
      loaded: true,
    });
    render(<Sidebar />);
    expect(screen.getByRole("button", { name: /General chat/ })).toBeInTheDocument();
    expect(screen.queryByText("Project chat")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /archived \(/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Acme" })).toBeInTheDocument();
  });

  test("New Project asks for a name, creates it and opens it", async () => {
    vi.mocked(projects.create).mockResolvedValue(project("p2", "Report"));
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: /new project/i }));
    const input = screen.getByLabelText("Project name");
    fireEvent.change(input, { target: { value: "Report" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(useUi.getState().view).toBe("project"));
    expect(projects.create).toHaveBeenCalledWith("Report");
    expect(useUi.getState().activeProjectId).toBe("p2");
    expect(screen.getByRole("button", { name: "Report" })).toHaveAttribute("aria-current", "page");
  });

  test("a refused name keeps the input open with the error", async () => {
    vi.mocked(projects.create).mockRejectedValue(new Error("A project named Acme already exists"));
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: /new project/i }));
    const input = screen.getByLabelText("Project name");
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("A project named Acme already exists")).toBeInTheDocument();
    expect(useUi.getState().view).toBe("chat");
  });

  test("the project of the active chat is highlighted; the section collapses and remembers it", () => {
    const now = Date.now();
    useConversations.setState({ items: [{ ...conv("c2", "Project chat", now), projectId: "p1" }], loaded: true });
    useChat.setState({ activeId: "c2" });
    const { unmount } = render(<Sidebar />);
    expect(screen.getByRole("button", { name: "Acme" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: /^projects$/i }));
    expect(screen.queryByRole("button", { name: "Acme" })).not.toBeInTheDocument();
    unmount();
    render(<Sidebar />);
    expect(screen.queryByRole("button", { name: "Acme" })).not.toBeInTheDocument();
  });

  test("top navigation lists New, Search and Workspace; New is highlighted on an empty new chat", () => {
    useChat.setState({ activeId: null, draft: {} });
    useUi.setState({ view: "chat" });
    render(<Sidebar />);
    const nav = screen.getByRole("group", { name: "Main navigation" });
    expect([...nav.querySelectorAll("button")].map((b) => b.textContent?.replace(/Ctrl\+\w/, ""))).toEqual(["New", "Search", "Workspace"]);
    expect(screen.getByRole("button", { name: "New chat" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "Search chats" }));
    expect(useUi.getState().searchOpen).toBe(true);
  });

  test("exactly one thing is highlighted: the Workspace, the open project, or the chat (and its project)", () => {
    const now = Date.now();
    useConversations.setState({
      items: [conv("c1", "General chat", now - 1000), { ...conv("c2", "Project chat", now), projectId: "p1" }],
      loaded: true,
    });
    const current = () => screen.queryAllByRole("button").filter((b) => b.getAttribute("aria-current") === "page").map((b) => b.textContent);

    // a project chat is open, but the Workspace page shows
    useChat.setState({ activeId: "c2" });
    useUi.setState({ view: "workspace" });
    const { rerender } = render(<Sidebar />);
    expect(current()).toEqual(["Workspace"]);

    // a general chat is open, but a project page shows
    act(() => {
      useChat.setState({ activeId: "c1" });
      useUi.setState({ view: "project", activeProjectId: "p1" });
    });
    rerender(<Sidebar />);
    expect(current()).toEqual(["Acme"]);

    // back on the chat: the chat row only
    act(() => useUi.setState({ view: "chat" }));
    rerender(<Sidebar />);
    expect(current()).toEqual([expect.stringContaining("General chat")]);

    // a project chat: its project
    act(() => useChat.setState({ activeId: "c2" }));
    rerender(<Sidebar />);
    expect(current()).toEqual(["Acme"]);
  });
});
