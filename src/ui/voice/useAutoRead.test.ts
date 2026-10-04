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
});
