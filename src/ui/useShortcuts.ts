import { useEffect } from "react";
import { isEditableTarget, matchShortcut } from "../lib/shortcuts";
import { useChat } from "../stores/chat";
import { useUi } from "../stores/ui";

/**
 * Global keyboard shortcuts:
 *  Ctrl+N new chat · Ctrl+K search · Ctrl+Shift+S toggle sidebar · Ctrl+, settings · Esc stop generation / close overlays
 */
export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ui = useUi.getState();
      if (matchShortcut(e, "ctrl+n")) {
        e.preventDefault();
        useChat.getState().newChat();
      } else if (matchShortcut(e, "ctrl+k")) {
        e.preventDefault();
        ui.setSearchOpen(!ui.searchOpen);
      } else if (matchShortcut(e, "ctrl+shift+s")) {
        e.preventDefault();
        ui.toggleSidebar();
      } else if (matchShortcut(e, "ctrl+,")) {
        e.preventDefault();
        ui.openSettings();
      } else if (matchShortcut(e, "escape")) {
        if (ui.searchOpen || ui.settingsOpen) return; // those overlays handle Escape themselves
        if (useChat.getState().streaming) {
          e.preventDefault();
          useChat.getState().stop();
        }
      } else if (matchShortcut(e, "ctrl+shift+c") && !isEditableTarget(e.target)) {
        // copy the last assistant reply
        const msgs = useChat.getState().messages;
        const last = [...msgs].reverse().find((m) => m.role === "assistant");
        const text = last?.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n\n");
        if (text) void navigator.clipboard.writeText(text);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
