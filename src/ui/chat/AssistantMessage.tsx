import { memo, useState } from "react";
import { FastForward } from "lucide-react";
import { BrandMark } from "../common/Brand";
import type { BranchInfo } from "../../engine/tree";
import type { Message, Part } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { cn } from "../../lib/cn";
import { BranchNav, DeleteBranchDialog } from "./BranchNav";
import { ErrorBanner } from "./ErrorBanner";
import { FileToolCard } from "./FileToolCard";
import { Markdown } from "./Markdown";
import { MessageActions, PinnedBadge } from "./MessageActions";
import { MessageStats } from "./MessageStats";
import { PendingStatus } from "./PendingStatus";
import { ReasoningBlock } from "./ReasoningBlock";
import { SourcesList } from "./SourcesList";
import { TokenView } from "./TokenView";
import { ToolCallCard } from "./ToolCallCard";
import { FileAccessCard } from "./FileAccessCard";

export interface AssistantMessageProps {
  message: Message;
  streaming: boolean;
  /** Offer the "Keep in context" action (not while a reply is streaming). */
  pinnable?: boolean;
  /** Sibling versions (regenerations) of this reply. */
  branch?: BranchInfo;
  /** Some reply is streaming (disables the version navigator). */
  busy?: boolean;
  /** Last reply and the provider can continue it. */
  canContinue?: boolean;
  /** Replaces the default Regenerate / Retry (compare columns regenerate with their own model). */
  onRegenerate?(): void;
  /** The provider can start a reply with given text (token confidence: branch from an alternative). */
  canPrefill?: boolean;
  /** Show the assistant avatar (off in compare columns). */
  avatar?: boolean;
}

type TextPart = Extract<Part, { type: "text" }>;

/** Replies that were cut off: Continue is offered prominently. */
function cutOff(m: Message): boolean {
  const reason = m.meta?.finishReason;
  const hasText = m.parts.some((p) => p.type === "text" && p.text.trim());
  return reason === "length" || reason === "aborted" || (!!m.meta?.error && hasText);
}

export const AssistantMessage = memo(function AssistantMessage({
  message,
  streaming,
  pinnable = false,
  branch,
  busy = false,
  canContinue = false,
  onRegenerate,
  canPrefill = false,
  avatar = true,
}: AssistantMessageProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showTokens, setShowTokens] = useState(false);
  const hasTokens = !streaming && message.parts.some((p) => p.type === "text" && !!p.tokens?.length);
  const tokenView = showTokens && hasTokens;
  const usedTools = message.parts.some((p) => p.type === "tool_call");
  // A new version starts from the prompting user message, so only replies without tool rounds can be branched.
  const pickReason = !canPrefill
    ? "This provider can't start a reply with given text"
    : busy
      ? "Wait for the current reply to finish"
      : usedTools
        ? "Not available for replies that used tools"
        : undefined;
  const pickAlternative = (prefill: string) => {
    setShowTokens(false);
    void useChat.getState().regenerate(message.id, { prefill });
  };
  const text = message.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n\n");
  const lastTextIndex = message.parts.map((p) => p.type).lastIndexOf("text");
  // Some servers stream reasoning even when asked not to, so "Show reasoning" also hides it here.
  const showReasoning = useSettings((s) => s.settings.generation.streamReasoning);
  const hasContent = message.parts.some((p) => p.type !== "reasoning" || showReasoning);
  const regenerate = onRegenerate ?? (() => void useChat.getState().regenerate(message.id));
  // Its own run's state when several replies stream (compare mode).
  const live = useChat((s) => (streaming ? (s.liveById?.[message.id] ?? s.live) : undefined));
  const last = message.parts[message.parts.length - 1];
  // Nothing streamed yet (the elapsed "Loading model…" state counts from the request start).
  const awaiting = message.parts.length === 0;
  // llama.cpp ends the reasoning server-side; elsewhere (can continue) the reply is stopped and continued
  // without thinking, which only works while it has no tool calls.
  const canAnswerNow =
    streaming &&
    last?.type === "reasoning" &&
    !!live &&
    !live.answerNowSent &&
    ((!!live.completionId && live.reasoningControl) || (!live.reasoningControl && !!live.canContinue && !message.parts.some((p) => p.type === "tool_call")));
  const continueReply = () => void useChat.getState().continueMessage(message.id);
  const prominentContinue = canContinue && cutOff(message);

  return (
    <div className="group flex gap-4 py-3 fade-in" data-role="assistant">
      {avatar && (
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-line bg-main">
          <BrandMark size={18} title="ZeeChat" />
        </div>
      )}
      <div className="min-w-0 flex-1">
        {message.meta?.notices?.map((n, i) => (
          <p key={i} className="mb-2 text-xs text-tertiary">
            {n}
          </p>
        ))}
        {message.parts.map((p, i) => {
          switch (p.type) {
            case "reasoning":
              if (!showReasoning) return null;
              return <ReasoningBlock key={i} text={p.text} durationMs={p.durationMs} streaming={streaming && i === message.parts.length - 1} />;
            case "tool_call":
              if ((p.name === "create_file" || p.name === "edit_file") && p.status === "done") return <FileToolCard key={p.id || i} part={p} />;
              return <ToolCallCard key={p.id || i} part={p} />;
            case "text":
              if (tokenView) {
                // One token view for all text parts, at the first one.
                if (message.parts.findIndex((x) => x.type === "text") !== i) return null;
                return (
                  <TokenView
                    key={i}
                    parts={message.parts.filter((x): x is TextPart => x.type === "text")}
                    onPick={pickReason ? undefined : pickAlternative}
                    pickDisabledReason={pickReason}
                  />
                );
              }
              return (
                <div key={i} className={cn(streaming && i === lastTextIndex && "cursor")}>
                  <Markdown source={p.text} />
                </div>
              );
            default:
              return null;
          }
        })}
        {streaming && live?.fileAccess && (
          <FileAccessCard request={live.fileAccess} onAnswer={(d) => useChat.getState().answerFileAccess(message.id, d)} />
        )}
        {canAnswerNow && (
          <button
            type="button"
            onClick={() => void useChat.getState().answerNow(message.id)}
            title="Stop thinking and write the answer now"
            className="mb-2 flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-xs text-secondary hover:bg-hover hover:text-primary"
          >
            <FastForward className="h-3.5 w-3.5" /> Answer now
          </button>
        )}
        {streaming && <PendingStatus live={live} awaiting={awaiting} />}
        {streaming && !hasContent && (
          <div className="flex h-7 items-center">
            <span className="h-3 w-3 animate-pulse rounded-full bg-primary" />
          </div>
        )}
        {message.meta?.error && <ErrorBanner message={message.meta.error} onRetry={regenerate} />}
        {!streaming && prominentContinue && (
          <button
            type="button"
            onClick={continueReply}
            title="Continue writing this reply"
            className="mb-1 mt-2 flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-xs text-secondary hover:bg-hover hover:text-primary"
          >
            <FastForward className="h-3.5 w-3.5" /> Continue
          </button>
        )}
        {!streaming && !!message.meta?.sources?.length && <SourcesList sources={message.meta.sources} />}
        {!streaming && <MessageStats meta={message.meta} />}
        {!streaming && message.meta?.pinned && <PinnedBadge className="mt-1" />}
        {!streaming && (
          <div className="mt-1 flex items-center gap-1">
            {branch && <BranchNav messageId={message.id} branch={branch} disabled={busy} />}
            <MessageActions
              message={message}
              text={text}
              onRegenerate={regenerate}
              onTogglePin={pinnable ? () => void useChat.getState().togglePin(message.id) : undefined}
              onContinue={canContinue && !prominentContinue ? continueReply : undefined}
              onDeleteBranch={branch && !busy ? () => setConfirmDelete(true) : undefined}
              onToggleTokens={hasTokens ? () => setShowTokens((v) => !v) : undefined}
              tokensShown={tokenView}
              className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
            />
          </div>
        )}
        {branch && <DeleteBranchDialog messageId={message.id} open={confirmDelete} onClose={() => setConfirmDelete(false)} />}
      </div>
    </div>
  );
});
