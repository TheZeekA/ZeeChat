// "Auto-read replies": reads each assistant reply aloud once it has finished streaming.

import { useEffect } from "react";
import { streamingReplyId, useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { messageSpeechText, useSpeech } from "../../stores/speech";

/** Subscribes to the chat store; call once (AppShell). */
export function useAutoRead() {
  useEffect(() => {
    // The chat that started streaming and the reply streaming in it (switching chats stops the run, but
    // `streaming` only ends after the other chat is already showing).
    let run: { conversationId: string | null; messageId?: string } | undefined;
    return useChat.subscribe((s, prev) => {
      if (s.streaming) {
        if (!prev.streaming || !run) run = { conversationId: s.activeId };
        if (run && s.activeId === run.conversationId) run.messageId = streamingReplyId(s.messages, s.liveById ?? {}) ?? run.messageId;
        return;
      }
      if (!prev.streaming) return;
      const ended = run ?? { conversationId: prev.activeId };
      run = undefined;
      if (!useSettings.getState().settings.voice.autoRead) return;
      // Only the chat that was streaming, and only a reply that actually finished (not stopped or failed).
      if (!ended || s.activeId !== ended.conversationId) return;
      const id = ended.messageId ?? streamingReplyId(s.messages, {});
      const reply = id ? s.messages.find((m) => m.id === id) : undefined;
      if (!reply || reply.role !== "assistant" || reply.meta?.error || reply.meta?.finishReason === "aborted") return;
      const text = messageSpeechText(reply);
      if (text.trim()) void useSpeech.getState().speak(reply.id, text);
    });
  }, []);
}

/** Stops reading when the user switches chats. */
export function useStopSpeechOnChatChange() {
  useEffect(
    () =>
      useChat.subscribe((s, prev) => {
        if (s.activeId !== prev.activeId && useSpeech.getState().speakingId) useSpeech.getState().stop();
      }),
    [],
  );
}
