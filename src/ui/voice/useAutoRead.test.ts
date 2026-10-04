import { renderHook } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import type { Message } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { useSpeech } from "../../stores/speech";
import { useAutoRead } from "./useAutoRead";

const reply = (over: Partial<Message> = {}): Message => ({ id: "a1", conversationId: "c", role: "assistant", parts: [{ type: "text", text: "The answer is **42**." }], createdAt: 1, ...over });

describe("useAutoRead", () => {
  const speak = vi.fn(async () => {});
  beforeEach(() => {
    speak.mockClear();
    useSpeech.setState({ speak });
    useChat.setState({ activeId: "c", streaming: true, messages: [] });
  });

  it("reads the reply when streaming ends and auto-read is on", () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, autoRead: true } } });
    renderHook(() => useAutoRead());
    useChat.setState({ streaming: false, messages: [reply()] });
    expect(speak).toHaveBeenCalledWith("a1", "The answer is **42**.");
  });

  it("stays quiet when off, on errors, or when the chat changed", () => {
    useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
    renderHook(() => useAutoRead());
    useChat.setState({ streaming: false, messages: [reply()] });
    expect(speak).not.toHaveBeenCalled();

    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, autoRead: true } } });
    useChat.setState({ streaming: true });
    useChat.setState({ streaming: false, messages: [reply({ meta: { error: "boom" } })] });
    useChat.setState({ streaming: true });
    useChat.setState({ streaming: false, activeId: "other", messages: [reply()] });
    expect(speak).not.toHaveBeenCalled();
  });

  it("skips stopped replies and the other chat's last reply after a switch mid-stream", () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, autoRead: true } } });
    renderHook(() => useAutoRead());
    useChat.setState({ streaming: false, messages: [reply({ meta: { finishReason: "aborted" } })] });
    expect(speak).not.toHaveBeenCalled();

    // Streaming in "c", the user opens "other" (whose last message is an old reply), then the run ends.
    useChat.setState({ activeId: "c", streaming: true, messages: [reply({ id: "live" })] });
    useChat.setState({ activeId: "other", messages: [reply({ id: "old", conversationId: "other" })] });
    useChat.setState({ streaming: false });
    expect(speak).not.toHaveBeenCalled();
  });

  it("reads the streaming reply even when a tool message ends the branch", () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, autoRead: true } } });
    renderHook(() => useAutoRead());
    const tool: Message = { id: "t1", conversationId: "c", role: "tool", parts: [{ type: "tool_result", toolCallId: "x", name: "now", content: "noon" }], createdAt: 2 };
    useChat.setState({ messages: [reply(), tool], liveById: { a1: { startedAt: 1, local: false, maybeLoading: false, reasoningControl: false } } });
    useChat.setState({ streaming: false, liveById: {} });
    expect(speak).toHaveBeenCalledWith("a1", "The answer is **42**.");
  });
});
