import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { Message } from "../../engine/types";

vi.mock("../../stores/chat", async (orig) => {
  const real = await orig<typeof import("../../stores/chat")>();
  real.useChat.setState({ edit: vi.fn().mockResolvedValue(undefined), togglePin: vi.fn().mockResolvedValue(undefined) } as never);
  return real;
});

import { UserMessage } from "./UserMessage";
import { useChat } from "../../stores/chat";

const msg = (meta?: Message["meta"]): Message => ({ id: "u1", conversationId: "c", role: "user", parts: [{ type: "text", text: "hello" }], createdAt: 1, meta });

test("editing an earlier message warns that everything after it is reprocessed", () => {
  render(<UserMessage message={msg()} editable isLast={false} />);
  fireEvent.click(screen.getByRole("button", { name: /edit message/i }));
  expect(screen.getByRole("note")).toHaveTextContent(/everything after this point will be reprocessed/i);
});

test("editing the last message shows no warning", () => {
  render(<UserMessage message={msg()} editable isLast />);
  fireEvent.click(screen.getByRole("button", { name: /edit message/i }));
  expect(screen.queryByRole("note")).toBeNull();
});

test("Keep in context toggles the pin; pinned messages show a badge", () => {
  const { rerender } = render(<UserMessage message={msg()} editable pinnable />);
  fireEvent.click(screen.getByRole("button", { name: /^keep in context$/i }));
  expect(useChat.getState().togglePin).toHaveBeenCalledWith("u1");
  rerender(<UserMessage message={msg({ pinned: true })} editable pinnable />);
  expect(screen.getByText(/kept in context/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /stop keeping in context/i })).toHaveAttribute("aria-pressed", "true");
});
