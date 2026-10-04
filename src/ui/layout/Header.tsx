import { PanelLeft, SlidersHorizontal, SquarePen } from "lucide-react";
import { useUi } from "../../stores/ui";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { Button } from "../common/Button";
import { Tooltip } from "../common/Tooltip";
import { hasChatSettings } from "../chat/ChatSettingsDialog";
import { ModelPicker } from "./ModelPicker";

export function Header() {
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const activeId = useChat((s) => s.activeId);
  const draft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const customised = hasChatSettings(activeId ? conv : draft);
  return (
    <header className="flex h-12 shrink-0 items-center gap-1 px-2">
      {!sidebarOpen && (
        <>
          <Tooltip label="Open sidebar" side="bottom">
            <Button variant="icon" aria-label="Open sidebar" onClick={toggleSidebar}>
              <PanelLeft className="h-5 w-5" />
            </Button>
          </Tooltip>
          <Tooltip label="New chat" side="bottom">
            <Button variant="icon" aria-label="New chat" onClick={() => useChat.getState().newChat()}>
              <SquarePen className="h-5 w-5" />
            </Button>
          </Tooltip>
        </>
      )}
      <ModelPicker />
      <div className="ml-auto">
        <Tooltip label={customised ? "Chat settings (customised)" : "Chat settings"} side="bottom">
          <Button variant="icon" aria-label="Chat settings" className="relative" onClick={() => useUi.getState().setChatSettingsOpen(true)}>
            <SlidersHorizontal className="h-5 w-5" />
            {customised && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-brand" aria-hidden />}
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}
