import { PanelLeft, SquarePen } from "lucide-react";
import { useUi } from "../../stores/ui";
import { useChat } from "../../stores/chat";
import { Button } from "../common/Button";
import { Tooltip } from "../common/Tooltip";
import { ModelPicker } from "./ModelPicker";

export function Header() {
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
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
    </header>
  );
}
