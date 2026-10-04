// "Sources" under a reply that used knowledge-base excerpts: the cited [n] list; a click shows the excerpt.

import { useState } from "react";
import { BookOpen, ChevronDown, ChevronRight } from "lucide-react";
import { kb } from "../../engine/ipc";
import { sourceLabel } from "../../engine/rag";
import type { KbSource } from "../../engine/types";

type Loaded = { state: "loading" } | { state: "ok"; text: string } | { state: "missing" };

export function SourcesList({ sources }: { sources: KbSource[] }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  const [texts, setTexts] = useState<Record<number, Loaded>>({});

  const toggle = async (s: KbSource) => {
    if (shown === s.n) {
      setShown(null);
      return;
    }
    setShown(s.n);
    if (texts[s.chunkId]?.state === "ok") return;
    setTexts((t) => ({ ...t, [s.chunkId]: { state: "loading" } }));
    try {
      const [chunk] = await kb.getChunks([s.chunkId]);
      setTexts((t) => ({ ...t, [s.chunkId]: chunk ? { state: "ok", text: chunk.text } : { state: "missing" } }));
    } catch {
      setTexts((t) => ({ ...t, [s.chunkId]: { state: "missing" } }));
    }
  };

  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 text-xs text-secondary hover:text-primary"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <BookOpen className="h-3.5 w-3.5" /> Sources ({sources.length})
      </button>
      {open && (
        <ol className="mt-1.5 flex flex-col gap-1 border-l-2 border-line pl-3">
          {sources.map((s) => {
            const loaded = texts[s.chunkId];
            return (
              <li key={s.n} className="text-xs">
                <button
                  type="button"
                  aria-expanded={shown === s.n}
                  onClick={() => void toggle(s)}
                  className="flex max-w-full items-baseline gap-1.5 text-left text-secondary hover:text-primary"
                >
                  <span className="shrink-0 font-medium tabular-nums text-primary">[{s.n}]</span>
                  <span className="truncate">{sourceLabel(s.doc, s.heading)}</span>
                </button>
                {shown === s.n && (
                  <div className="selectable mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-hover px-2.5 py-2 leading-relaxed text-secondary">
                    {!loaded || loaded.state === "loading"
                      ? "Loading…"
                      : loaded.state === "ok"
                        ? loaded.text
                        : "This excerpt is no longer available (the document or knowledge base was deleted)."}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
