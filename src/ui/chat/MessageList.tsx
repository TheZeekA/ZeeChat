import { useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { Message } from "../../engine/types";
import { AssistantMessage } from "./AssistantMessage";
import { UserMessage } from "./UserMessage";

export interface MessageListProps {
  messages: Message[];
  streaming: boolean;
}

const NEAR_BOTTOM_PX = 200;

export function MessageList({ messages, streaming }: MessageListProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const [showJump, setShowJump] = useState(false);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < NEAR_BOTTOM_PX;
    setFollow(near);
    setShowJump(!near);
  };

  useEffect(() => {
    const el = scroller.current;
    if (!el || !follow) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, streaming, follow]);

  const jump = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setFollow(true);
    setShowJump(false);
  };

  const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
  const lastIdx = messages.length - 1;

  return (
    <div className="relative h-full">
      <div ref={scroller} onScroll={onScroll} className="h-full overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 pb-6 pt-2">
          {messages.map((m, i) => {
            if (m.role === "user") {
              return <UserMessage key={m.id} message={m} editable={!streaming} isLast={i === lastUserIdx} pinnable={!streaming} />;
            }
            if (m.role === "assistant") {
              return <AssistantMessage key={m.id} message={m} streaming={streaming && i === lastIdx} pinnable={!streaming} />;
            }
            return null; // tool messages are rendered inside the assistant's tool cards
          })}
        </div>
      </div>
      {showJump && (
        <button
          type="button"
          aria-label="Scroll to bottom"
          onClick={jump}
          className="fade-in absolute bottom-3 left-1/2 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-elevated text-primary shadow"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
