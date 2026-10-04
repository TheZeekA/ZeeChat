// Compare mode: the replies of one compare send side by side (stacked on narrow windows), each with
// its model, stats and a "Keep this one" button that makes it the conversation's branch.

import { Check, Clock } from "lucide-react";
import type { Message } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useChat, type ComparingState } from "../../stores/chat";
import { AssistantMessage } from "./AssistantMessage";

export interface CompareViewProps {
  /** The group's replies (oldest first). */
  replies: Message[];
  /** The compare send in progress for this group: runs without a reply yet show as queued columns. */
  comparing?: ComparingState;
  /** Some reply is streaming (Keep is disabled until all are done). */
  busy: boolean;
  /** Reply on the visible branch (the chat's own model's, unless another was picked). */
  activeReplyId?: string;
}

export function CompareView({ replies, comparing, busy, activeReplyId }: CompareViewProps) {
  const liveById = useChat((s) => s.liveById);
  const queued = (comparing?.runs ?? []).filter((r) => !r.messageId || !replies.some((m) => m.id === r.messageId));
  const columns = replies.length + queued.length;
  return (
    <div
      data-testid="compare-view"
      className={cn("grid grid-cols-1 gap-3 py-3", columns >= 3 ? "lg:grid-cols-3 md:grid-cols-2" : "md:grid-cols-2")}
    >
      {replies.map((m) => {
        const streaming = !!liveById[m.id];
        return (
          <section
            key={m.id}
            aria-label={`Reply from ${m.meta?.model ?? "model"}`}
            className={cn("flex min-w-0 flex-col rounded-2xl border border-line px-4 pb-3 pt-2", m.id === activeReplyId && "border-line-strong")}
          >
            <header className="flex items-center gap-2 border-b border-line pb-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium text-primary" title={m.meta?.provider ? `${m.meta.provider} · ${m.meta.model}` : m.meta?.model}>
                {m.meta?.model ?? "Model"}
              </span>
              {m.meta?.provider && <span className="shrink-0 truncate text-xs text-tertiary">{m.meta.provider}</span>}
            </header>
            <div className="min-w-0 flex-1">
              <AssistantMessage
                message={m}
                streaming={streaming}
                busy={busy}
                avatar={false}
                onRegenerate={() => void useChat.getState().regenerateCompared(m.id)}
              />
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void useChat.getState().keepReply(m.id)}
              title={busy ? "Wait for every reply to finish" : "Continue the conversation with this reply"}
              className="mt-1 flex items-center justify-center gap-1.5 self-start rounded-full border border-line px-3 py-1 text-xs text-secondary enabled:hover:bg-hover enabled:hover:text-primary disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" /> Keep this one
            </button>
          </section>
        );
      })}
      {queued.map((r) => (
        <section key={`${r.providerId}::${r.modelId}`} aria-label={`Reply from ${r.label}`} className="flex min-w-0 flex-col rounded-2xl border border-dashed border-line px-4 pb-3 pt-2">
          <header className="border-b border-line pb-2 text-sm font-medium text-primary">{r.label}</header>
          <p className="flex items-center gap-1.5 py-3 text-xs text-tertiary">
            <Clock className="h-3.5 w-3.5" /> Waiting to start…
          </p>
        </section>
      ))}
    </div>
  );
}
