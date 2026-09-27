import { Check, Copy, Pencil, RotateCw } from "lucide-react";
import type { Message } from "../../engine/types";
import { cn } from "../../lib/cn";
import { Tooltip } from "../common/Tooltip";
import { useCopy } from "./CodeBlock";

export interface MessageActionsProps {
  message: Message;
  text: string;
  onRegenerate?(): void;
  onEdit?(): void;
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

export function MessageActions({ message, text, onRegenerate, onEdit, className }: MessageActionsProps) {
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
