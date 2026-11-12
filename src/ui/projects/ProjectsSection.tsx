// The sidebar's Projects list: collapsible (remembered), with an inline "New Project" name prompt.

import { useRef, useState } from "react";
import { ChevronDown, ChevronRight, Folder, Plus } from "lucide-react";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { useUi } from "../../stores/ui";

const OPEN_KEY = "zeechat.projectsOpen";

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== "closed";
  } catch {
    return true;
  }
}

const errorText = (e: unknown) =>
  e instanceof Error ? e.message : e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);

/** The project the open (or draft) chat belongs to. */
function useActiveChatProject(): string | undefined {
  const activeId = useChat((s) => s.activeId);
  const draftProject = useChat((s) => s.draft.projectId);
  const activeProject = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId)?.projectId : undefined));
  return activeId ? activeProject : draftProject;
}

export function ProjectsSection() {
  const items = useProjects((s) => s.items);
  const view = useUi((s) => s.view);
  const activeProjectId = useUi((s) => s.activeProjectId);
  const chatProject = useActiveChatProject();
  const [open, setOpen] = useState(readOpen);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const busy = useRef(false);

  const toggle = () => {
    setOpen((v) => {
      try {
        localStorage.setItem(OPEN_KEY, v ? "closed" : "open");
      } catch {
        // ignore
      }
      return !v;
    });
  };

  const startNaming = () => {
    setName("");
    setError(undefined);
    setNaming(true);
    if (!open) toggle();
  };

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNaming(false);
      return;
    }
    if (busy.current) return;
    busy.current = true;
    try {
      const p = await useProjects.getState().create(trimmed);
      setNaming(false);
      useUi.getState().openProject(p.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      busy.current = false;
    }
  };

  return (
    <div className="px-2 pt-2">
      <div className="flex items-center">
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="flex flex-1 items-center gap-1 px-2.5 py-1 text-xs font-semibold text-tertiary hover:text-primary"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Projects
        </button>
        <button
          type="button"
          aria-label="New Project"
          title="New Project"
          onClick={startNaming}
          className="rounded-md p-1 text-tertiary hover:bg-hover hover:text-primary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      {open && (
        <ul className="flex max-h-[35vh] flex-col gap-0.5 overflow-y-auto">
          {naming && (
            <li>
              <input
                autoFocus
                aria-label="Project name"
                placeholder="Project name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(undefined);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submit();
                  if (e.key === "Escape") setNaming(false);
                }}
                onBlur={() => {
                  if (!name.trim()) setNaming(false);
                }}
                className="w-full rounded-lg border border-line-strong bg-main px-2.5 py-1.5 text-sm text-primary outline-none"
              />
              {error && (
                <p role="alert" className="px-2.5 pt-1 text-xs text-danger">
                  {error}
                </p>
              )}
            </li>
          )}
          {items.map((p) => {
            // the project page shown, or the project of the chat shown; nothing on the Workspace page
            const selected = view === "project" ? activeProjectId === p.id : view === "chat" && chatProject === p.id;
            return (
              <li key={p.id}>
                <button
                  type="button"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => useUi.getState().openProject(p.id)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-primary transition-colors",
                    selected ? "bg-active" : "hover:bg-hover",
                  )}
                >
                  <Folder className="h-4 w-4 shrink-0 text-secondary" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
