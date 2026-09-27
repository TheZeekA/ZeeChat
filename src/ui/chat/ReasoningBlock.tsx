import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn";

export interface ReasoningBlockProps {
  text: string;
  durationMs?: number;
  streaming: boolean;
}

export function ReasoningBlock({ text, durationMs, streaming }: ReasoningBlockProps) {
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    if (!streaming) setOpen(false);
  }, [streaming]);

  const seconds = durationMs !== undefined ? Math.max(1, Math.round(durationMs / 1000)) : undefined;
  const label = streaming ? "Thinking…" : seconds !== undefined ? `Thought for ${seconds}s` : "Thought process";

  return (
    <div className="my-2">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={cn("flex items-center gap-1 text-sm text-secondary hover:text-primary", streaming && "animate-pulse")}
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {label}
      </button>
      {open && (
        <div className="selectable mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap border-l-2 border-line pl-3 text-sm leading-relaxed text-secondary">
          {text}
        </div>
      )}
    </div>
  );
}
