// Switches the main area back to the chat whenever a chat is opened or a new one started (sidebar,
// search palette, Ctrl+N) while another main view is showing.

import { useEffect } from "react";
import { useChat } from "../stores/chat";
import { useUi } from "../stores/ui";

export function useViewSync() {
  useEffect(
    () =>
      useChat.subscribe((s, prev) => {
        if (s.activeId !== prev.activeId || s.draft !== prev.draft) useUi.getState().setView("chat");
      }),
    [],
  );
}
