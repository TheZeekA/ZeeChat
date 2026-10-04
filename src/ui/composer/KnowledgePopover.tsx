// Composer "Knowledge" menu: attach knowledge bases to the chat, plus chips for the attached ones.

import { BookOpen, Check, Loader2, Settings2, X } from "lucide-react";
import { useKnowledge } from "../../stores/knowledge";
import { useUi } from "../../stores/ui";
import { Popover } from "../common/Popover";

export interface KnowledgePopoverProps {
  open: boolean;
  onClose(): void;
  anchor: HTMLElement | null;
}

export function KnowledgePopover({ open, onClose, anchor }: KnowledgePopoverProps) {
  const kbs = useKnowledge((s) => s.kbs);
  const attached = useKnowledge((s) => s.chatKbIds);
  const regular = kbs.filter((k) => !k.ephemeral);

  return (
    <Popover open={open} onClose={onClose} anchor={anchor} side="top" ariaLabel="Knowledge" className="w-[300px] p-2">
      <div className="px-2 pb-1.5 pt-1 text-xs font-semibold text-tertiary">Knowledge bases for this chat</div>
      {regular.length === 0 && <p className="px-2 py-2 text-xs text-secondary">No knowledge bases yet. Create one to search your documents.</p>}
      {regular.map((k) => {
        const on = attached.includes(k.id);
        return (
          <button
            key={k.id}
            type="button"
            role="menuitemcheckbox"
            aria-checked={on}
            onClick={() => void useKnowledge.getState().toggleChatKb(k.id)}
            className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-hover"
          >
            <span className="flex h-4 w-4 items-center justify-center text-primary">{on && <Check className="h-4 w-4" />}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-primary">{k.name}</span>
              <span className="block text-xs text-tertiary">
                {k.docCount} document{k.docCount === 1 ? "" : "s"} · {k.embedModel}
              </span>
            </span>
          </button>
        );
      })}
      <div className="mt-1 border-t border-line pt-1">
        <button
          type="button"
          onClick={() => {
            onClose();
            useUi.getState().openSettings("knowledge");
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-secondary hover:bg-hover"
        >
          <Settings2 className="h-4 w-4" /> Manage knowledge bases…
        </button>
      </div>
    </Popover>
  );
}

/** Chips for the KBs attached to the chat (temporary ones show their indexing state). */
export function KnowledgeChips() {
  const kbs = useKnowledge((s) => s.kbs);
  const attached = useKnowledge((s) => s.chatKbIds);
  const busy = useKnowledge((s) => s.busy);
  const docs = useKnowledge((s) => s.docs);
  const progress = useKnowledge((s) => s.progress);
  const items = attached.map((id) => kbs.find((k) => k.id === id)).filter((k) => !!k);
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-4 pt-3" aria-label="Attached knowledge">
      {items.map((k) => {
        const indexing = !!busy[k.id];
        const prog = (docs[k.id] ?? []).map((d) => progress[d.id]).find((p) => !!p);
        return (
          <span key={k.id} className="flex h-7 items-center gap-1.5 rounded-full border border-line bg-main pl-2.5 pr-1 text-xs text-primary">
            {indexing ? <Loader2 className="h-3.5 w-3.5 animate-spin text-secondary" /> : <BookOpen className="h-3.5 w-3.5 text-secondary" />}
            <span className="max-w-[180px] truncate" title={k.ephemeral ? `${k.name} (indexed attachment)` : k.name}>
              {k.name}
            </span>
            {indexing && prog && prog.total > 0 && (
              <span className="tabular-nums text-tertiary">{Math.round((prog.done / prog.total) * 100)}%</span>
            )}
            <button
              type="button"
              aria-label={`Detach ${k.name}`}
              onClick={() => void useKnowledge.getState().toggleChatKb(k.id)}
              className="flex h-5 w-5 items-center justify-center rounded-full text-tertiary hover:bg-hover hover:text-primary"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
