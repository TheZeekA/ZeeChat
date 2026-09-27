import type { ReactNode } from "react";
import { useChat } from "../../stores/chat";
import { EmptyState } from "./EmptyState";
import { ErrorBanner } from "./ErrorBanner";
import { MessageList } from "./MessageList";

export interface ChatViewProps {
  /** The composer element; rendered centred on the empty state and docked at the bottom otherwise. */
  composer: ReactNode;
  onSuggestion?(text: string): void;
}

export function ChatView({ composer, onSuggestion }: ChatViewProps) {
  const messages = useChat((s) => s.messages);
  const streaming = useChat((s) => s.streaming);
  const error = useChat((s) => s.error);
  const activeId = useChat((s) => s.activeId);

  if (!activeId && messages.length === 0) {
    return (
      <div className="flex h-full flex-col">
        {error && (
          <div className="mx-auto w-full max-w-3xl px-4 pt-2">
            <ErrorBanner message={error} />
          </div>
        )}
        <div className="min-h-0 flex-1">
          <EmptyState composer={composer} onSuggestion={onSuggestion} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <MessageList messages={messages} streaming={streaming} />
      </div>
      <div className="shrink-0 px-4 pb-2">
        <div className="mx-auto w-full max-w-3xl">
          {error && <ErrorBanner message={error} onRetry={() => useChat.getState().clearError()} />}
          {composer}
          <p className="pt-2 text-center text-xs text-tertiary">ZeeChat can make mistakes. Check important info.</p>
        </div>
      </div>
    </div>
  );
}
