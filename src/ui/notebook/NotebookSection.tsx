// Sidebar section listing notebooks (raw completion mode).

import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, NotebookPen, Plus, Trash2 } from "lucide-react";
import { cn } from "../../lib/cn";
import { useNotebooks } from "../../stores/notebooks";
import { useUi } from "../../stores/ui";
import { ConfirmDialog } from "../common/Modal";
import { Tooltip } from "../common/Tooltip";

const PREF = "zeechat.notebooksOpen";

function readOpen(): boolean {
  try {
    return localStorage.getItem(PREF) === "open";
  } catch {
    return false;
  }
}

export function NotebookSection() {
  const items = useNotebooks((s) => s.items);
  const activeId = useNotebooks((s) => s.activeId);
  const view = useUi((s) => s.view);
  const [open, setOpenState] = useState(readOpen);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const setOpen = (v: boolean) => {
    setOpenState(v);
    try {
      localStorage.setItem(PREF, v ? "open" : "closed");
    } catch {
      // ignore
    }
  };
  useEffect(() => {
    if (!useNotebooks.getState().loaded) void useNotebooks.getState().load();
  }, []);
  const show = (id: string) => {
    useNotebooks.getState().open(id);
    useUi.getState().setView("notebook");
  };
  const create = async () => {
    setOpen(true);
    useUi.getState().setView("notebook");
    try {
      await useNotebooks.getState().create();
    } catch (e) {
      console.error("Failed to create notebook", e);
    }
  };
  const confirming = items.find((n) => n.id === confirmId);

  return (
    <div className="mt-2">
      <div className="group flex items-center">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            if (!open && !items.length) useUi.getState().setView("notebook");
          }}
          className="flex flex-1 items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-tertiary hover:text-primary"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Notebooks{items.length ? ` (${items.length})` : ""}
        </button>
        <Tooltip label="New notebook">
          <button
            type="button"
            aria-label="New notebook"
            onClick={() => void create()}
            className="mr-1 flex h-6 w-6 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-primary"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      {open && (
        <ul className="flex flex-col gap-0.5" aria-label="Notebooks">
          {items.length === 0 && <li className="px-2.5 py-1.5 text-xs text-tertiary">No notebooks yet.</li>}
          {items.map((n) => {
            const active = view === "notebook" && n.id === activeId;
            return (
              <li key={n.id} className="group relative">
                <button
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => show(n.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-primary transition-colors",
                    active ? "bg-active" : "hover:bg-hover",
                  )}
                >
                  <NotebookPen className="h-3.5 w-3.5 shrink-0 text-tertiary" />
                  <span className="min-w-0 flex-1 truncate pr-6">{n.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${n.title}`}
                  onClick={() => setConfirmId(n.id)}
                  className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-tertiary opacity-0 hover:text-primary group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={!!confirming}
        title="Delete notebook?"
        message={`"${confirming?.title ?? ""}" will be permanently deleted.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const id = confirmId;
          setConfirmId(null);
          if (id) void useNotebooks.getState().remove(id);
        }}
        onCancel={() => setConfirmId(null)}
      />
    </div>
  );
}
