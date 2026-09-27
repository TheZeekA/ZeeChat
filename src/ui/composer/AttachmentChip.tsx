import { FileText, X } from "lucide-react";
import type { Part } from "../../engine/types";

export interface AttachmentChipProps {
  part: Part;
  onRemove(): void;
}

function ext(name: string): string {
  const e = name.split(".").pop() ?? "";
  return e && e !== name ? e.toUpperCase() : "FILE";
}

export function AttachmentChip({ part, onRemove }: AttachmentChipProps) {
  const name = part.type === "image" ? (part.name ?? "image") : part.type === "file" ? part.name : "attachment";
  return (
    <div className="group relative shrink-0">
      {part.type === "image" ? (
        <img src={`data:${part.mime};base64,${part.data}`} alt={name} className="h-14 w-14 rounded-xl border border-line object-cover" />
      ) : part.type === "file" ? (
        <div className="flex h-14 items-center gap-2 rounded-xl border border-line bg-main px-2.5 pr-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-pink-500 text-white">
            <FileText className="h-4 w-4" />
          </span>
          <span className="min-w-0">
            <span className="block max-w-[160px] truncate text-sm font-medium text-primary">{part.name}</span>
            <span className="block text-xs text-tertiary">{ext(part.name)}</span>
          </span>
        </div>
      ) : null}
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
        className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-line bg-main text-primary opacity-0 shadow transition-opacity group-hover:opacity-100 focus:opacity-100"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
