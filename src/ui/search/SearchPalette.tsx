import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquare, Search } from "lucide-react";
import type { SearchHit } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useUi } from "../../stores/ui";

const DEBOUNCE_MS = 150;

export function SearchPalette() {
  const open = useUi((s) => s.searchOpen);
  const setOpen = useUi((s) => s.setSearchOpen);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selected, setSelected] = useState(0);
  const [searching, setSearching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const requestId = useRef(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setHits([]);
      setSelected(0);
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const id = ++requestId.current;
    const t = setTimeout(() => {
      void useConversations
        .getState()
        .search(q)
        .then((r) => {
          if (id !== requestId.current) return;
          setHits(r);
          setSelected(0);
        })
        .catch(() => setHits([]))
        .finally(() => {
          if (id === requestId.current) setSearching(false);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, open]);

  const choose = (hit: SearchHit) => {
    setOpen(false);
    // A hit can be chosen from the Workspace or a project page; the chat opens in the chat view.
    useUi.getState().setView("chat");
    void useChat.getState().open(hit.conversationId);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(hits.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = hits[selected];
      if (hit) choose(hit);
    }
  };

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-40 flex items-start justify-center bg-backdrop pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div role="dialog" aria-label="Search chats" className="fade-in w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-main shadow-[var(--shadow)]">
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Search className="h-5 w-5 text-tertiary" />
          <input
            ref={input}
            type="search"
            role="searchbox"
            aria-label="Search chats"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search chats…"
            className="selectable h-14 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-tertiary"
          />
          <kbd className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-tertiary">Esc</kbd>
        </div>
        <div role="listbox" aria-label="Results" className="max-h-[50vh] overflow-y-auto p-2">
          {!query.trim() ? (
            <p className="px-3 py-6 text-center text-sm text-tertiary">Type to search across chat titles and messages.</p>
          ) : hits.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-tertiary">{searching ? "Searching…" : "No matching chats."}</p>
          ) : (
            hits.map((h, i) => (
              <button
                key={h.conversationId}
                type="button"
                role="option"
                aria-selected={i === selected}
                onMouseEnter={() => setSelected(i)}
                onClick={() => choose(h)}
                className={cn("flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left", i === selected ? "bg-active" : "hover:bg-hover")}
              >
                <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-tertiary" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-primary">{h.title}</span>
                  {h.snippet && h.snippet !== h.title && <span className="block truncate text-xs text-secondary">{h.snippet}</span>}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
