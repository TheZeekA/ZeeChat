import { useEffect, useRef } from "react";
import { Lock } from "lucide-react";
import type { FileAccessDecision, FileAccessRequest } from "../../engine/fileAccess";

/** Paths shown before the rest collapse into "and N more". */
const MAX_SHOWN = 5;

/** "May the model look at your existing files?": shown in the streaming reply until the user answers. */
export function FileAccessCard({ request, onAnswer }: { request: FileAccessRequest; onAnswer(d: FileAccessDecision): void }) {
  // Focus the card itself, not a button: a stray Enter from the composer must not grant anything.
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => card.current?.focus(), [request.callId]);
  const lists = request.tools.includes("list_files");
  const shown = request.paths.slice(0, MAX_SHOWN);
  const more = request.paths.length - shown.length;
  const btn = "rounded-full border border-line px-3 py-1 text-xs hover:bg-hover hover:text-primary";

  return (
    <div
      ref={card}
      tabIndex={-1}
      role="group"
      aria-label="The model wants to look at your existing files"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onAnswer("deny");
        }
      }}
      className="my-2 rounded-lg border border-line bg-elevated p-3 text-sm"
    >
      <div className="flex items-start gap-2">
        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
        <div className="min-w-0 flex-1">
          <p className="text-primary">The model wants to look at your existing files.</p>
          {lists && <p className="mt-1 text-xs text-secondary">It wants to list the files in your Workspace.</p>}
          {request.paths.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-secondary">
              {shown.map((p) => (
                <li key={p} className="truncate font-mono">
                  {p}
                </li>
              ))}
              {more > 0 && <li>and {more} more</li>}
            </ul>
          )}
          <p className="mt-1 text-xs text-tertiary">Allowing also covers any other files it needs in this reply.</p>
          <div className="mt-2.5 flex flex-wrap gap-2 text-secondary">
            <button type="button" className={btn} onClick={() => onAnswer("once")}>
              Allow this time
            </button>
            <button type="button" className={btn} onClick={() => onAnswer("chat")}>
              Allow for this chat
            </button>
            <button type="button" className={btn} onClick={() => onAnswer("deny")}>
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
