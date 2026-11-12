import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, MoreHorizontal, Pencil, Pin, PinOff, Trash2, Download } from "lucide-react";
import type { Conversation } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useConversations } from "../../stores/conversations";
import { useChat } from "../../stores/chat";
import { useUi } from "../../stores/ui";
import { ConfirmDialog } from "../common/Modal";
import { MenuItem, Popover } from "../common/Popover";

export interface SidebarItemProps {
  conversation: Conversation;
  active: boolean;
  onExport?(conversation: Conversation, format: "md" | "json"): void;
  /** Small text after the title (the project page shows the chat's last-updated date). */
  meta?: string;
}

export function SidebarItem({ conversation: c, active, onExport, meta }: SidebarItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(c.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const store = useConversations();

  useEffect(() => {
    if (renaming) {
      setDraft(c.title);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [renaming, c.title]);

  const commitRename = async () => {
    setRenaming(false);
    if (!draft.trim() || draft.trim() === c.title) return;
    try {
      await store.rename(c.id, draft);
    } catch (e) {
      useUi.getState().setNotice(`Couldn't rename the chat: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const remove = async () => {
    setConfirmDelete(false);
    const wasActive = useChat.getState().activeId === c.id;
    try {
      await store.remove(c.id);
      if (wasActive) {
        // A new chat would switch to the chat view; deleting from the project page stays there.
        const { view } = useUi.getState();
        useChat.getState().newChat(c.projectId);
        useUi.getState().setView(view);
      }
    } catch (e) {
      useUi.getState().setNotice(`Couldn't delete the chat: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <li className="group relative">
      {renaming ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          className="w-full rounded-lg border border-line-strong bg-main px-2.5 py-1.5 text-sm text-primary outline-none"
          aria-label="Conversation title"
        />
      ) : (
        <button
          type="button"
          aria-current={active ? "page" : undefined}
          onClick={() => {
            useUi.getState().setView("chat");
            void useChat.getState().open(c.id);
          }}
          onDoubleClick={() => setRenaming(true)}
          className={cn(
            "flex w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-primary transition-colors",
            active ? "bg-active" : "hover:bg-hover",
          )}
        >
          <span className={cn("min-w-0 flex-1 truncate", !meta && "pr-6")}>{c.title}</span>
          {meta && <span className="shrink-0 pl-3 pr-7 text-xs text-tertiary">{meta}</span>}
        </button>
      )}
      {!renaming && (
        <button
          ref={menuBtn}
          type="button"
          aria-label="More options"
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen(true);
          }}
          className={cn(
            "absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-secondary hover:text-primary",
            "opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100",
            (menuOpen || active) && "opacity-100",
          )}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      )}
      <Popover open={menuOpen} onClose={() => setMenuOpen(false)} anchor={menuBtn.current} align="end" role="menu" ariaLabel="Conversation options">
        <MenuItem icon={<Pencil />} onSelect={() => { setMenuOpen(false); setRenaming(true); }}>
          Rename
        </MenuItem>
        <MenuItem icon={c.pinned ? <PinOff /> : <Pin />} onSelect={() => { setMenuOpen(false); void store.pin(c.id, !c.pinned); }}>
          {c.pinned ? "Unpin" : "Pin"}
        </MenuItem>
        {onExport && (
          <>
            <MenuItem icon={<Download />} onSelect={() => { setMenuOpen(false); onExport(c, "md"); }}>
              Export as Markdown
            </MenuItem>
            <MenuItem icon={<Download />} onSelect={() => { setMenuOpen(false); onExport(c, "json"); }}>
              Export as JSON
            </MenuItem>
          </>
        )}
        <MenuItem icon={c.archived ? <ArchiveRestore /> : <Archive />} onSelect={() => { setMenuOpen(false); void store.archive(c.id, !c.archived); }}>
          {c.archived ? "Unarchive" : "Archive"}
        </MenuItem>
        <MenuItem icon={<Trash2 />} danger onSelect={() => { setMenuOpen(false); setConfirmDelete(true); }}>
          Delete
        </MenuItem>
      </Popover>
      <ConfirmDialog
        open={confirmDelete}
        title="Delete chat?"
        message={
          <>
            This will delete <strong className="text-primary">{c.title}</strong>. This can't be undone.
          </>
        }
        confirmLabel="Delete"
        danger
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      />
    </li>
  );
}
