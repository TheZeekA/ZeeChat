import { memo } from "react";
import { BrandMark } from "../common/Brand";
import type { Message } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { cn } from "../../lib/cn";
import { ErrorBanner } from "./ErrorBanner";
import { Markdown } from "./Markdown";
import { MessageActions, PinnedBadge } from "./MessageActions";
import { MessageStats } from "./MessageStats";
import { ReasoningBlock } from "./ReasoningBlock";
import { ToolCallCard } from "./ToolCallCard";

export interface AssistantMessageProps {
  message: Message;
  streaming: boolean;
  /** Offer the "Keep in context" action (not while a reply is streaming). */
  pinnable?: boolean;
}

export const AssistantMessage = memo(function AssistantMessage({ message, streaming, pinnable = false }: AssistantMessageProps) {
  const text = message.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n\n");
  const lastTextIndex = message.parts.map((p) => p.type).lastIndexOf("text");
  // Some servers stream reasoning even when asked not to, so "Show reasoning" also hides it here.
  const showReasoning = useSettings((s) => s.settings.generation.streamReasoning);
  const hasContent = message.parts.some((p) => p.type !== "reasoning" || showReasoning);
  const regenerate = () => void useChat.getState().regenerate(message.id);

  return (
    <div className="group flex gap-4 py-3 fade-in" data-role="assistant">
      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-line bg-main">
        <BrandMark size={18} title="ZeeChat" />
      </div>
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
              return <ToolCallCard key={p.id || i} part={p} />;
            case "text":
              return (
                <div key={i} className={cn(streaming && i === lastTextIndex && "cursor")}>
                  <Markdown source={p.text} />
                </div>
              );
            default:
              return null;
          }
        })}
        {streaming && !hasContent && (
          <div className="flex h-7 items-center">
            <span className="h-3 w-3 animate-pulse rounded-full bg-primary" />
          </div>
        )}
        {message.meta?.error && <ErrorBanner message={message.meta.error} onRetry={regenerate} />}
        {!streaming && <MessageStats meta={message.meta} />}
        {!streaming && message.meta?.pinned && <PinnedBadge className="mt-1" />}
        {!streaming && (
          <MessageActions
            message={message}
            text={text}
            onRegenerate={regenerate}
            onTogglePin={pinnable ? () => void useChat.getState().togglePin(message.id) : undefined}
            className="mt-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
          />
        )}
      </div>
    </div>
  );
});
