// A project's page: its name (renamed inline), its chats, and the files in its folder (add by picking
// or dropping files), plus Open folder / Delete project and the folder-missing banner.

import { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, FilePlus, FolderOpen, Pencil, SquarePen, Trash2 } from "lucide-react";
import type { Conversation, Project, WsFile } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { useUi } from "../../stores/ui";
import { useWorkspace } from "../../stores/workspace";
import { Button } from "../common/Button";
import { ConfirmDialog } from "../common/Modal";
import { SidebarItem } from "../layout/SidebarItem";
import { FILE_GRID, FileRow } from "../workspace/FileRow";

const errorText = (e: unknown) =>
  e instanceof Error ? e.message : e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
const notify = (what: string, e: unknown) => useUi.getState().setNotice(`Couldn't ${what}: ${errorText(e)}`);

export function ProjectView({ onExport }: { onExport?(conversation: Conversation, format: "md" | "json"): void }) {
  const id = useUi((s) => s.activeProjectId);
  const project = useProjects((s) => (id ? s.items.find((p) => p.id === id) : undefined));
  const loaded = useProjects((s) => s.loaded);

  // Re-check the folder on disk each time a project page opens (it may have been deleted by hand).
  useEffect(() => {
    void useProjects.getState().load();
  }, [id]);

  if (!project) {
    return <p className="mx-auto mt-16 max-w-sm px-6 text-center text-sm text-tertiary">{loaded ? "This project no longer exists." : "Loading…"}</p>;
  }
  return <ProjectPage key={project.id} project={project} onExport={onExport} />;
}

function ProjectPage({ project: p, onExport }: { project: Project; onExport?(conversation: Conversation, format: "md" | "json"): void }) {
  const allChats = useConversations((s) => s.items);
  const chats = useMemo(() => allChats.filter((c) => c.projectId === p.id), [allChats, p.id]);
  const activeId = useChat((s) => s.activeId);
  const allFiles = useWorkspace((s) => s.files);
  const files = useMemo(() => allFiles.filter((f) => f.projectId === p.id).sort((a, b) => b.mtime - a.mtime), [allFiles, p.id]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dragging, setDragging] = useState(false);
  const ws = useWorkspace.getState();

  // Rescan the folder on open, after it is recreated, and after a rename (the files' paths changed).
  useEffect(() => {
    if (!p.folderMissing) void useWorkspace.getState().refresh({ kind: "project", id: p.id });
  }, [p.id, p.folderMissing, p.folder]);

  // Files dropped from Explorer arrive through Tauri's webview events as real paths.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const e = event.payload;
        if (e.type === "over" || e.type === "enter") setDragging(true);
        else if (e.type === "leave") setDragging(false);
        else if (e.type === "drop") {
          setDragging(false);
          if (!p.folderMissing) void useWorkspace.getState().importFiles(p.id, e.paths);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [p.id, p.folderMissing]);

  const newChat = () => {
    useChat.getState().newChat(p.id);
    useUi.getState().setView("chat");
  };

  const addFiles = async () => {
    try {
      const picked = await openDialog({ multiple: true, directory: false, title: `Add files to ${p.name}` });
      if (!picked) return;
      await useWorkspace.getState().importFiles(p.id, Array.isArray(picked) ? picked : [picked]);
    } catch (e) {
      notify("add the files", e);
    }
  };

  const recreate = async () => {
    try {
      await useProjects.getState().recreateFolder(p.id);
    } catch (e) {
      notify("recreate the folder", e);
    }
  };

  const remove = async () => {
    setConfirmDelete(false);
    const chat = useChat.getState();
    const showingOne = chat.activeId ? chats.some((c) => c.id === chat.activeId) : chat.draft.projectId === p.id;
    try {
      await useProjects.getState().remove(p.id);
      if (showingOne) useChat.getState().newChat();
      useUi.getState().setView("chat");
    } catch (e) {
      notify("delete the project", e);
    }
  };

  const goToChat = (f: WsFile) => {
    if (!f.conversationId) return;
    useUi.getState().setView("chat");
    void useChat.getState().open(f.conversationId);
  };

  const chatCount = `${chats.length} ${chats.length === 1 ? "chat" : "chats"}`;

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {dragging && !p.folderMissing && (
        <div className="pointer-events-none absolute inset-3 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-line-strong bg-main/80 text-sm text-secondary">
          Drop files to add them to {p.name}
        </div>
      )}
      <header className="flex flex-wrap items-center gap-3 px-6 pt-5 pb-3">
        <ProjectName project={p} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={newChat}>
            <SquarePen className="h-4 w-4" /> New chat
          </Button>
          <Button variant="secondary" disabled={p.folderMissing} onClick={() => void ws.reveal(undefined, p.id)}>
            <FolderOpen className="h-4 w-4" /> Open folder
          </Button>
          <Button variant="secondary" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="h-4 w-4" /> Delete project
          </Button>
        </div>
      </header>

      {p.folderMissing && (
        <div role="alert" className="mx-6 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-red-400/40 bg-red-500/10 px-3 py-2 text-sm text-primary">
          <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
          <span className="min-w-0 flex-1">This project's folder is missing. It may have been moved or deleted outside ZeeChat.</span>
          <Button variant="secondary" size="sm" onClick={() => void recreate()}>
            Recreate folder
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setConfirmDelete(true)}>
            Remove project
          </Button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        <section aria-label="Chats" className="mb-6">
          <h2 className="px-2.5 pb-1.5 text-xs font-semibold text-tertiary">Chats</h2>
          {chats.length === 0 ? (
            <p className="px-2.5 py-2 text-sm text-tertiary">No chats yet. Start one with New chat; it can read and write this project's files.</p>
          ) : (
            <ul className="flex max-w-2xl flex-col gap-0.5">
              {chats.map((c) => (
                <SidebarItem key={c.id} conversation={c} active={c.id === activeId} onExport={onExport} meta={new Date(c.updatedAt).toLocaleDateString()} />
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Files">
          <div className="flex items-center gap-2 px-2.5 pb-1.5">
            <h2 className="text-xs font-semibold text-tertiary">Files</h2>
            <Button variant="ghost" size="sm" className="ml-auto" disabled={p.folderMissing} onClick={() => void addFiles()}>
              <FilePlus className="h-4 w-4" /> Add files
            </Button>
          </div>
          {files.length === 0 ? (
            <p className="px-2.5 py-2 text-sm text-tertiary">No files yet. Add files or drop them here; chats in this project can also create them.</p>
          ) : (
            <>
              <div className={`${FILE_GRID} border-b border-line px-2.5 pb-2 text-xs font-semibold text-tertiary`}>
                <span />
                <span>Name</span>
                <span>Project</span>
                <span>Modified</span>
                <span>Size</span>
                <span />
              </div>
              <ul className="mt-1 flex flex-col">
                {files.map((f) => (
                  <FileRow
                    key={f.id}
                    file={f}
                    onOpen={(x) => void ws.open(x.id)}
                    onReveal={(x) => void ws.reveal(x.id)}
                    onRename={(x, name) => void ws.rename(x.id, name)}
                    onTrash={(x) => void ws.trash(x.id)}
                    onGoToChat={goToChat}
                  />
                ))}
              </ul>
            </>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete project?"
        message={`Delete “${p.name}”? This removes its ${chatCount} and moves its folder to the Recycle Bin.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

/** The project's name as a heading; the pencil (or a double-click) turns it into an input. */
function ProjectName({ project: p }: { project: Project }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(p.name);
  // Enter / Escape / blur can all fire for one edit; only the first counts.
  const settled = useRef(false);

  const start = () => {
    settled.current = false;
    setDraft(p.name);
    setEditing(true);
  };
  const finish = (commit: boolean) => {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const name = draft.trim();
    if (commit && name && name !== p.name) {
      useProjects
        .getState()
        .rename(p.id, name)
        .catch((e) => notify("rename the project", e));
    }
  };

  if (editing) {
    return (
      <input
        autoFocus
        aria-label="Project name"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish(true);
          if (e.key === "Escape") finish(false);
        }}
        className="min-w-0 rounded-lg border border-line-strong bg-main px-2 py-1 text-xl font-semibold text-primary outline-none"
      />
    );
  }
  return (
    <div className="flex min-w-0 items-center gap-1">
      <h1 className="truncate text-xl font-semibold text-primary" onDoubleClick={start}>
        {p.name}
      </h1>
      <Button variant="icon" size="sm" aria-label="Rename project" onClick={start}>
        <Pencil className="h-4 w-4" />
      </Button>
    </div>
  );
}
