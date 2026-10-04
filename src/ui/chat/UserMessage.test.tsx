import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { Message } from "../../engine/types";

vi.mock("../../stores/chat", async (orig) => {
  const real = await orig<typeof import("../../stores/chat")>();
  real.useChat.setState({
    edit: vi.fn().mockResolvedValue(undefined),
    togglePin: vi.fn().mockResolvedValue(undefined),
    switchBranch: vi.fn().mockResolvedValue(undefined),
    deleteBranch: vi.fn().mockResolvedValue(undefined),
  } as never);
  return real;
});

import { UserMessage } from "./UserMessage";
import { useChat } from "../../stores/chat";

const msg = (meta?: Message["meta"]): Message => ({ id: "u1", conversationId: "c", role: "user", parts: [{ type: "text", text: "hello" }], createdAt: 1, meta });

test("editing sends a new version; earlier messages on a local model get a re-processing hint", () => {
  const { unmount } = render(<UserMessage message={msg()} editable isLast={false} local />);
  fireEvent.click(screen.getByRole("button", { name: /edit message/i }));
  expect(screen.getByText(/new version/i)).toBeInTheDocument();
  expect(screen.getByRole("note")).toHaveTextContent(/re-reads the conversation from this point/i);
  expect(screen.queryByText(/replaced/i)).toBeNull();
  unmount();
});

test("editing the last message, or on a hosted model, shows no re-processing hint", () => {
  const { unmount } = render(<UserMessage message={msg()} editable isLast local />);
  fireEvent.click(screen.getByRole("button", { name: /edit message/i }));
  expect(screen.queryByRole("note")).toBeNull();
  unmount();
  render(<UserMessage message={msg()} editable isLast={false} />);
  fireEvent.click(screen.getByRole("button", { name: /edit message/i }));
  expect(screen.queryByRole("note")).toBeNull();
});

test("the version navigator switches between edits and is disabled while streaming", () => {
  const branch = { index: 1, count: 3, ids: ["u0", "u1", "u2"] };
  const { rerender } = render(<UserMessage message={msg()} editable branch={branch} />);
  expect(screen.getByText("2 / 3")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /next version/i }));
  expect(useChat.getState().switchBranch).toHaveBeenCalledWith("u1", 1);
  fireEvent.click(screen.getByRole("button", { name: /previous version/i }));
  expect(useChat.getState().switchBranch).toHaveBeenCalledWith("u1", -1);
  rerender(<UserMessage message={msg()} editable={false} branch={branch} busy />);
  expect(screen.getByRole("button", { name: /next version/i })).toBeDisabled();
  expect(screen.getByRole("button", { name: /previous version/i })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /delete this version/i })).toBeNull();
});

test("no navigator without siblings; delete this version asks first", () => {
  const { rerender } = render(<UserMessage message={msg()} editable />);
  expect(screen.queryByRole("group", { name: /versions/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /delete this version/i })).toBeNull();
  rerender(<UserMessage message={msg()} editable branch={{ index: 0, count: 2, ids: ["u1", "u9"] }} />);
  expect(screen.getByRole("button", { name: /previous version/i })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /delete this version/i }));
  expect(useChat.getState().deleteBranch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
  expect(useChat.getState().deleteBranch).toHaveBeenCalledWith("u1");
});

test("Keep in context toggles the pin; pinned messages show a badge", () => {
  const { rerender } = render(<UserMessage message={msg()} editable pinnable />);
  fireEvent.click(screen.getByRole("button", { name: /^keep in context$/i }));
  expect(useChat.getState().togglePin).toHaveBeenCalledWith("u1");
  rerender(<UserMessage message={msg({ pinned: true })} editable pinnable />);
  expect(screen.getByText(/kept in context/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /stop keeping in context/i })).toHaveAttribute("aria-pressed", "true");
});
