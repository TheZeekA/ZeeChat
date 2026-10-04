// "Auto-read replies": reads each assistant reply aloud once it has finished streaming.

import { useEffect } from "react";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { messageSpeechText, useSpeech } from "../../stores/speech";

/** Subscribes to the chat store; call once (AppShell). */
export function useAutoRead() {
  useEffect(
    () =>
      useChat.subscribe((s, prev) => {
        if (!prev.streaming || s.streaming) return;
        if (!useSettings.getState().settings.voice.autoRead) return;
        // Only the chat that was streaming, and only a reply that actually finished.
        if (s.activeId !== prev.activeId) return;
        const last = s.messages[s.messages.length - 1];
        if (!last || last.role !== "assistant" || last.meta?.error) return;
        const text = messageSpeechText(last);
        if (text.trim()) void useSpeech.getState().speak(last.id, text);
      }),
    [],
  );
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
