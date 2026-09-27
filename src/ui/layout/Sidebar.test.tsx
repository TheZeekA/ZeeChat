import { vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import type { Conversation } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: {
    listMessages: vi.fn().mockResolvedValue([]),
    updateConversation: vi.fn().mockResolvedValue(undefined),
    deleteConversation: vi.fn().mockResolvedValue(undefined),
  },
}));

import { Sidebar } from "./Sidebar";
import { useConversations } from "../../stores/conversations";
import { useChat } from "../../stores/chat";
import { useUi } from "../../stores/ui";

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
