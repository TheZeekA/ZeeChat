import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FolderOpen, PanelLeft, Plus, Search, Settings } from "lucide-react";
import { groupConversations } from "../../lib/dates";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";
import { Tooltip } from "../common/Tooltip";
import { SidebarItem } from "./SidebarItem";
import { ProjectsSection } from "../projects/ProjectsSection";
import type { Conversation } from "../../engine/types";
import { cn } from "../../lib/cn";

export interface SidebarProps {
  onExport?(conversation: Conversation, format: "md" | "json"): void;
}

export function Sidebar({ onExport }: SidebarProps) {
  const items = useConversations((s) => s.items);
  const activeId = useChat((s) => s.activeId);
  const ui = useUi();
  // A chat row is highlighted only while the chat itself shows (not the Workspace or a project page).
  const shownChatId = ui.view === "chat" ? activeId : null;
  // "New" is highlighted on an empty new chat (a new chat inside a project highlights that project instead).
  const draftInProject = useChat((s) => !!s.draft.projectId);
  const newChatShown = ui.view === "chat" && !activeId && !draftInProject;
  // Project chats live on their project's page, never in the history.
  const general = useMemo(() => items.filter((c) => !c.projectId), [items]);
  const groups = useMemo(() => groupConversations(general.filter((c) => !c.archived)), [general]);
  const archived = useMemo(() => general.filter((c) => c.archived), [general]);
  const [showArchived, setShowArchived] = useState(false);

  return (
    <aside
      className={cn(
        "flex h-full shrink-0 flex-col bg-sidebar transition-[width] duration-200 ease-out overflow-hidden",
        ui.sidebarOpen ? "w-[260px]" : "w-0",
      )}
      aria-label="Sidebar"
      aria-hidden={!ui.sidebarOpen}
    >
      <div className="flex w-[260px] flex-col h-full">
        <div className="flex items-center px-2 pt-2.5 pb-1">
          <Tooltip label="Close sidebar" side="bottom">
            <Button variant="icon" aria-label="Close sidebar" onClick={ui.toggleSidebar}>
              <PanelLeft className="h-5 w-5" />
            </Button>
          </Tooltip>
        </div>

        <div className="flex flex-col gap-0.5 px-2 pt-1" role="group" aria-label="Main navigation">
          <NavItem
            icon={<Plus />}
            label="New"
            ariaLabel="New chat"
            shortcut="Ctrl+N"
            current={newChatShown}
            onClick={() => useChat.getState().newChat()}
          />
          <NavItem
            icon={<Search />}
            label="Search"
            ariaLabel="Search chats"
            shortcut="Ctrl+K"
            onClick={() => ui.setSearchOpen(true)}
          />
          <NavItem
            icon={<FolderOpen />}
            label="Workspace"
            current={ui.view === "workspace"}
            onClick={() => ui.openWorkspace()}
          />
        </div>

        <ProjectsSection />

        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" aria-label="Chat history">
          {groups.length === 0 && archived.length === 0 && (
            <p className="px-2.5 py-6 text-center text-xs text-tertiary">Your chats will appear here.</p>
          )}
          {groups.map((g) => (
            <div key={g.label} className="mt-4 first:mt-2">
              <h3 className="px-2.5 pb-1.5 text-xs font-semibold text-tertiary">{g.label}</h3>
              <ul className="flex flex-col gap-0.5">
                {g.items.map((c) => (
                  <SidebarItem key={c.id} conversation={c} active={c.id === shownChatId} onExport={onExport} />
                ))}
              </ul>
            </div>
          ))}
          {archived.length > 0 && (
            <div className="mt-4">
              <button
                type="button"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((v) => !v)}
                className="flex w-full items-center gap-1 px-2.5 pb-1.5 text-xs font-semibold text-tertiary hover:text-primary"
              >
                {showArchived ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                Archived ({archived.length})
              </button>
              {showArchived && (
                <ul className="flex flex-col gap-0.5">
                  {archived.map((c) => (
                    <SidebarItem key={c.id} conversation={c} active={c.id === shownChatId} onExport={onExport} />
                  ))}
                </ul>
              )}
            </div>
          )}
        </nav>

        <div className="border-t border-line p-2">
          <button
            type="button"
            onClick={() => ui.openSettings()}
            className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-sm text-primary hover:bg-hover"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-elevated border border-line">
              <Settings className="h-4 w-4" />
            </span>
            <span className="font-medium">Settings</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

interface NavItemProps {
  icon: React.ReactNode;
  label: string;
  /** Accessible name when it differs from the visible label (e.g. "New" → "New chat"). */
  ariaLabel?: string;
  /** Keyboard shortcut shown at the right edge on hover. */
  shortcut?: string;
  current?: boolean;
  onClick(): void;
}

/** One row of the top navigation (New, Search, Workspace): icon + label, full width. */
function NavItem({ icon, label, ariaLabel, shortcut, current, onClick }: NavItemProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "group flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[15px] text-primary transition-colors",
        current ? "bg-active" : "hover:bg-hover",
      )}
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center [&>svg]:h-[18px] [&>svg]:w-[18px]">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {shortcut && <span className="text-xs text-tertiary opacity-0 transition-opacity group-hover:opacity-100">{shortcut}</span>}
    </button>
  );
}
