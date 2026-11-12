import { ChevronRight } from "lucide-react";
import type { McpToolInfo } from "../../engine/tools/types";
import { cn } from "../../lib/cn";

export const toolCountLabel = (n: number) => `${n} tool${n === 1 ? "" : "s"}`;

/** "14 tools ›" as a disclosure button; the list itself is rendered by McpToolList. */
export function ToolCountToggle({
  label,
  open,
  onToggle,
  controls,
  className,
}: {
  label: string;
  open: boolean;
  onToggle(): void;
  controls: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className={cn("inline-flex items-center gap-0.5 rounded hover:underline focus-visible:underline", className)}
    >
      {label}
      <ChevronRight className={cn("h-3 w-3 transition-transform", open && "rotate-90")} aria-hidden />
    </button>
  );
}

/** The tools an MCP server provides: name plus the server's own description. */
export function McpToolList({ id, tools, className }: { id: string; tools: McpToolInfo[]; className?: string }) {
  if (!tools.length) {
    return (
      <p id={id} className={cn("text-xs text-tertiary", className)}>
        This server provides no tools.
      </p>
    );
  }
  return (
    <ul id={id} aria-label="Tools" className={cn("flex max-h-64 flex-col gap-1.5 overflow-y-auto", className)}>
      {tools.map((t) => (
        <li key={t.name} className="min-w-0 text-xs">
          <code className="font-mono text-primary">{t.name}</code>
          {t.description && <p className="line-clamp-2 text-tertiary" title={t.description}>{t.description}</p>}
        </li>
      ))}
    </ul>
  );
}
