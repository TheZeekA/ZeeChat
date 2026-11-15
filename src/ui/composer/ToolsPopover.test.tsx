import { vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import type { Conversation } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useSettings } from "../../stores/settings";
import { ToolsPopover } from "./ToolsPopover";

const conv = (params?: Conversation["params"]): Conversation => ({
  id: "c1",
  title: "Chat",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p1",
  modelId: "m1",
  pinned: false,
  archived: false,
  ...(params ? { params } : {}),
});

test("'Allow for this chat' shows in the Tools popover and Reset takes it back", () => {
  const setParams = vi.fn().mockResolvedValue(undefined);
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useConversations.setState({ items: [conv({ fileAccess: "allow", temperature: 0.5 })], loaded: true, setParams } as never);
  useChat.setState({ activeId: "c1" });
  render(<ToolsPopover open onClose={() => {}} anchor={document.body} />);
  expect(screen.getByText("Files: allowed for this chat")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  expect(setParams).toHaveBeenCalledWith("c1", { fileAccess: undefined, temperature: 0.5 });
});

test("nothing is shown when the chat has no grant", () => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useConversations.setState({ items: [conv()], loaded: true } as never);
  useChat.setState({ activeId: "c1" });
  render(<ToolsPopover open onClose={() => {}} anchor={document.body} />);
  expect(screen.queryByText("Files: allowed for this chat")).toBeNull();
});
