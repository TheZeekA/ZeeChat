import { ChevronLeft, ChevronRight } from "lucide-react";
import type { BranchInfo } from "../../engine/tree";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { ConfirmDialog } from "../common/Modal";

export interface BranchNavProps {
  messageId: string;
  branch: BranchInfo;
  /** Disabled while a reply is streaming. */
  disabled?: boolean;
  className?: string;
}

/** `‹ 2 / 3 ›`: switches between the versions (siblings) of a message. */
export function BranchNav({ messageId, branch, disabled = false, className }: BranchNavProps) {
  const go = (to: -1 | 1) => void useChat.getState().switchBranch(messageId, to);
  const btn = "flex h-7 w-6 items-center justify-center rounded-md text-secondary enabled:hover:bg-hover enabled:hover:text-primary disabled:opacity-30";
  return (
    <div className={cn("flex items-center text-xs text-secondary", className)} role="group" aria-label="Versions">
      <button type="button" aria-label="Previous version" className={btn} disabled={disabled || branch.index === 0} onClick={() => go(-1)}>
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-[2.5rem] text-center tabular-nums" aria-live="polite">
        {branch.index + 1} / {branch.count}
      </span>
      <button type="button" aria-label="Next version" className={btn} disabled={disabled || branch.index === branch.count - 1} onClick={() => go(1)}>
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** "Delete this version": asks first, then removes the message and everything after it. */
export function DeleteBranchDialog({ messageId, open, onClose }: { messageId: string; open: boolean; onClose(): void }) {
  return (
    <ConfirmDialog
      open={open}
      title="Delete this version?"
      message="This version of the message and everything after it in this branch will be deleted. Other versions are kept."
      confirmLabel="Delete"
      danger
      onCancel={onClose}
      onConfirm={() => {
        onClose();
        void useChat.getState().deleteBranch(messageId);
      }}
    />
  );
}
