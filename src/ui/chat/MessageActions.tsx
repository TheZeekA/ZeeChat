import { Check, Copy, Pencil, Pin, PinOff, RotateCw } from "lucide-react";
import type { Message } from "../../engine/types";
import { cn } from "../../lib/cn";
import { Tooltip } from "../common/Tooltip";
import { useCopy } from "./CodeBlock";

export interface MessageActionsProps {
  message: Message;
  text: string;
  onRegenerate?(): void;
  onEdit?(): void;
  /** "Keep in context" toggle (meta.pinned). */
  onTogglePin?(): void;
  className?: string;
}

function metaLabel(m: Message): string | undefined {
  const meta = m.meta;
  if (!meta) return undefined;
  const bits: string[] = [];
  if (meta.model) bits.push(meta.model);
  if (meta.tokensIn !== undefined || meta.tokensOut !== undefined) bits.push(`${meta.tokensIn ?? "?"} in / ${meta.tokensOut ?? "?"} out tokens`);
  if (meta.durationMs !== undefined) bits.push(`${(meta.durationMs / 1000).toFixed(1)}s`);
  return bits.length ? bits.join(" · ") : undefined;
}

export function MessageActions({ message, text, onRegenerate, onEdit, onTogglePin, className }: MessageActionsProps) {
  const { copied, copy } = useCopy(text);
  const meta = metaLabel(message);
  const btn = "flex h-7 w-7 items-center justify-center rounded-md text-secondary hover:bg-hover hover:text-primary";
  return (
    <div className={cn("flex items-center gap-0.5 text-xs", className)}>
      <Tooltip label={copied ? "Copied!" : "Copy"}>
        <button type="button" aria-label="Copy message" className={btn} onClick={() => void copy()}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </Tooltip>
      {onEdit && (
        <Tooltip label="Edit">
          <button type="button" aria-label="Edit message" className={btn} onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {onTogglePin && (
        <Tooltip label={message.meta?.pinned ? "Stop keeping in context" : "Keep in context"}>
          <button
            type="button"
            aria-label={message.meta?.pinned ? "Stop keeping in context" : "Keep in context"}
            aria-pressed={!!message.meta?.pinned}
            className={btn}
            onClick={onTogglePin}
          >
            {message.meta?.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
          </button>
        </Tooltip>
      )}
      {onRegenerate && (
        <Tooltip label="Regenerate">
          <button type="button" aria-label="Regenerate response" className={btn} onClick={onRegenerate}>
            <RotateCw className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {meta && message.role !== "assistant" && <span className="ml-1 truncate text-tertiary">{meta}</span>}
    </div>
  );
}

/** Always-visible marker on messages the overflow policy must keep. */
export function PinnedBadge({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-1 text-xs text-tertiary", className)} title="Never left out when the chat outgrows the context window">
      <Pin className="h-3 w-3" /> Kept in context
    </span>
  );
}
