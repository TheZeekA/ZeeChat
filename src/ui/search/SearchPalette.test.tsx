import { vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { searchConversations: vi.fn(), listMessages: vi.fn().mockResolvedValue([]) },
}));

import { SearchPalette } from "./SearchPalette";
import { db } from "../../engine/ipc";
import { useUi } from "../../stores/ui";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";

/** Advances the debounce timer and lets pending promises settle. */
async function settle(ms = 160) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(db.searchConversations).mockReset().mockResolvedValue([
    { conversationId: "c1", title: "Rust lifetimes", snippet: "…explain lifetimes…" },
    { conversationId: "c2", title: "Trip", snippet: "Trip" },
  ]);
  useConversations.setState({ items: [], loaded: true });
  useChat.setState({ activeId: null, messages: [], streaming: false });
  useUi.setState({ searchOpen: true, sidebarOpen: true, settingsOpen: false });
});

afterEach(() => {
  vi.useRealTimers();
});

test("debounces the query, shows title and snippet", async () => {
  render(<SearchPalette />);
  const input = screen.getByRole("searchbox", { name: /search chats/i });
  fireEvent.change(input, { target: { value: "li" } });
  fireEvent.change(input, { target: { value: "lif" } });
  expect(db.searchConversations).not.toHaveBeenCalled();
  await settle();
  expect(db.searchConversations).toHaveBeenCalledTimes(1);
  expect(db.searchConversations).toHaveBeenCalledWith("lif");
  expect(screen.getByText("Rust lifetimes")).toBeInTheDocument();
  expect(screen.getByText("…explain lifetimes…")).toBeInTheDocument();
});

test("arrow keys move the selection and Enter opens the hit; Escape closes", async () => {
  render(<SearchPalette />);
  const input = screen.getByRole("searchbox", { name: /search chats/i });
  fireEvent.change(input, { target: { value: "x" } });
  await settle();
  expect(screen.getByText("Trip")).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: /Trip/ })).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(useChat.getState().activeId).toBe("c2");
  expect(useUi.getState().searchOpen).toBe(false);

  act(() => useUi.setState({ searchOpen: true }));
  fireEvent.keyDown(screen.getByRole("searchbox", { name: /search chats/i }), { key: "Escape" });
  expect(useUi.getState().searchOpen).toBe(false);
});

test("a hit for a project chat opens it in the chat view, and its project is the highlighted one", async () => {
  useConversations.setState({
    items: [{ id: "c2", title: "Trip", createdAt: 1, updatedAt: 1, providerId: "p", modelId: "m", pinned: false, archived: false, projectId: "p1" }],
  });
  useUi.setState({ view: "project", activeProjectId: "p1" });
  render(<SearchPalette />);
  const input = screen.getByRole("searchbox", { name: /search chats/i });
  fireEvent.change(input, { target: { value: "trip" } });
  await settle();
  fireEvent.click(screen.getByRole("option", { name: /Trip/ }));
  expect(useChat.getState().activeId).toBe("c2");
  expect(useUi.getState().view).toBe("chat");
  expect(useConversations.getState().items.find((c) => c.id === useChat.getState().activeId)?.projectId).toBe("p1");
});

test("empty query shows a hint instead of searching", async () => {
  render(<SearchPalette />);
  await settle(200);
  expect(db.searchConversations).not.toHaveBeenCalled();
  expect(screen.getByText(/type to search/i)).toBeInTheDocument();
});
