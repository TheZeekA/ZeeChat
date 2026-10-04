import { memo, useState } from "react";
import { FileText } from "lucide-react";
import type { BranchInfo } from "../../engine/tree";
import type { Message, Part } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { Button } from "../common/Button";
import { BranchNav, DeleteBranchDialog } from "./BranchNav";
import { MessageActions, PinnedBadge } from "./MessageActions";

export interface UserMessageProps {
  message: Message;
  editable: boolean;
  /** False for earlier messages (an edit there makes a local server re-process the prompt from that point). */
  isLast?: boolean;
  /** The chat runs on a local server (shows the re-processing hint when editing an earlier message). */
  local?: boolean;
  /** Offer the "Keep in context" action. */
  pinnable?: boolean;
  /** Sibling versions (edits) of this message. */
  branch?: BranchInfo;
  /** A reply is streaming (disables the version navigator). */
  busy?: boolean;
}

function fileLabel(p: Extract<Part, { type: "file" }>): string {
  const ext = p.name.split(".").pop()?.toUpperCase();
  return ext && ext !== p.name.toUpperCase() ? ext : "FILE";
}

export const UserMessage = memo(function UserMessage({
  message,
  editable,
  isLast = true,
  local = false,
  pinnable = false,
  branch,
  busy = false,
}: UserMessageProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const text = message.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n");
  const images = message.parts.filter((p): p is Extract<Part, { type: "image" }> => p.type === "image");
  const files = message.parts.filter((p): p is Extract<Part, { type: "file" }> => p.type === "file");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);

  const save = async () => {
    setEditing(false);
    if (draft.trim() && draft.trim() !== text.trim()) await useChat.getState().edit(message.id, draft);
  };

  return (
    <div className="group flex flex-col items-end py-3 fade-in" data-role="user">
      {images.length > 0 && (
        <div className="mb-2 flex max-w-[70%] flex-wrap justify-end gap-2">
          {images.map((img, i) => (
            <img key={i} src={`data:${img.mime};base64,${img.data}`} alt={img.name ?? "attachment"} className="max-h-72 max-w-full rounded-2xl object-contain" />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="mb-2 flex max-w-[70%] flex-wrap justify-end gap-2">
          {files.map((f, i) => (
            <div key={i} className="flex items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-sm" title={`${f.name} · ${f.size} bytes`}>
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-pink-500 text-white">
                <FileText className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block max-w-[200px] truncate font-medium text-primary">{f.name}</span>
                <span className="block text-xs text-tertiary">{fileLabel(f)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
      {editing ? (
        <div className="w-full max-w-[85%] rounded-3xl bg-user p-3">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
            rows={Math.min(12, Math.max(2, draft.split("\n").length))}
            className="selectable w-full resize-none bg-transparent px-2 py-1 text-primary outline-none"
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(false);
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void save();
            }}
          />
          <p className="px-2 pt-1 text-xs text-tertiary">Sends as a new version; the original stays available with ‹ ›.</p>
          {!isLast && local && (
            <p role="note" className="px-2 pt-1 text-xs text-secondary">
              The local model re-reads the conversation from this point, which can take a while in a long chat.
            </p>
          )}
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void save()}>
              Send
            </Button>
          </div>
        </div>
      ) : (
        text && (
          <div className="selectable max-w-[70%] whitespace-pre-wrap break-words rounded-3xl bg-user px-5 py-2.5 text-primary">{text}</div>
        )
      )}
      {!editing && message.meta?.pinned && <PinnedBadge className="mt-1" />}
      {!editing && (
        <div className="mt-1 flex items-center gap-1">
          <MessageActions
            message={message}
            text={text}
            onTogglePin={pinnable ? () => void useChat.getState().togglePin(message.id) : undefined}
            onEdit={editable ? () => {
              setDraft(text);
              setEditing(true);
            } : undefined}
            onDeleteBranch={branch && !busy ? () => setConfirmDelete(true) : undefined}
            className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
          />
          {branch && <BranchNav messageId={message.id} branch={branch} disabled={busy} />}
        </div>
      )}
      {branch && <DeleteBranchDialog messageId={message.id} open={confirmDelete} onClose={() => setConfirmDelete(false)} />}
    </div>
  );
});
