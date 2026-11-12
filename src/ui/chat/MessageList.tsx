import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { activeCompareGroup } from "../../engine/compare";
import { buildTree } from "../../engine/tree";
import type { Message } from "../../engine/types";
import { chatCapabilities, streamingReplyId, useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { AssistantMessage } from "./AssistantMessage";
import { CompareView } from "./CompareView";
import { UserMessage } from "./UserMessage";

export interface MessageListProps {
  messages: Message[];
  streaming: boolean;
}

const NEAR_BOTTOM_PX = 200;

export function MessageList({ messages, streaming }: MessageListProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Whether new content should keep the view pinned to the bottom. A ref, so programmatic
  // scrolls and content growth never race a stale state value.
  const follow = useRef(true);
  const lastTop = useRef(0);
  const [showJump, setShowJump] = useState(false);

  const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
  const lastUserId = lastUserIdx >= 0 ? messages[lastUserIdx].id : undefined;
  const lastIdx = messages.length - 1;
  const activeId = useChat((s) => s.activeId);

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < NEAR_BOTTOM_PX;
    // Only the user scrolling up stops following; our own scrolls (and smooth jumps) only go down.
    if (distance < 2) follow.current = true;
    else if (el.scrollTop < lastTop.current) follow.current = false;
    else if (near) follow.current = true;
    lastTop.current = el.scrollTop;
    setShowJump(!near);
  };

  // Opening a chat or sending a message always shows the latest, even if scrolled up before.
  useLayoutEffect(() => {
    follow.current = true;
    setShowJump(false);
    toBottom();
  }, [activeId, lastUserId]);

  useLayoutEffect(() => {
    if (follow.current) toBottom();
  }, [messages, streaming]);

  // Content can grow after render (markdown, highlighting, images); keep up with it while following.
  useEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (follow.current) toBottom();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const jump = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setShowJump(false);
  };

  const branches = useChat((s) => s.branches);
  const liveById = useChat((s) => s.liveById);
  // The streaming reply: after a tool round the leaf is a tool message, not the assistant still answering.
  const streamingId = streaming ? streamingReplyId(messages, liveById) : undefined;
  const providers = useProviders((s) => s.providers);
  const conversations = useConversations((s) => s.items);
  // Recomputed when the chat or its provider changes.
  const caps = useMemo(() => chatCapabilities(activeId), [activeId, providers, conversations]);
  // Compare mode: the latest user message's replies side by side (until one is kept).
  const nodes = useChat((s) => s.nodes);
  const comparing = useChat((s) => s.comparing);
  const compare = useMemo(() => {
    // Ordinary chats don't need the tree rebuilt on every streamed token.
    if (!comparing && !messages.some((m) => m.meta?.compareGroup && !m.meta.compareKept)) return undefined;
    return activeCompareGroup(buildTree(nodes), messages, comparing);
  }, [nodes, messages, comparing]);
  const shown = compare ? messages.slice(0, compare.anchorIndex + 1) : messages;

  return (
    <div className="relative h-full">
      <div ref={scroller} onScroll={onScroll} className="h-full overflow-y-auto">
        <div ref={content}>
        <div className="mx-auto w-full max-w-3xl px-4 pb-6 pt-2">
          {shown.map((m, i) => {
            if (m.role === "user") {
              return (
                <UserMessage
                  key={m.id}
                  message={m}
                  editable={!streaming}
                  isLast={i === lastUserIdx}
                  local={caps.local}
                  pinnable={!streaming}
                  branch={branches[m.id]}
                  busy={streaming}
                />
              );
            }
            if (m.role === "assistant") {
              const last = i === lastIdx;
              return (
                <AssistantMessage
                  key={m.id}
                  message={m}
                  streaming={m.id === streamingId}
                  pinnable={!streaming}
                  branch={branches[m.id]}
                  busy={streaming}
                  canContinue={last && !streaming && caps.canContinue && !m.parts.some((p) => p.type === "tool_call")}
                  canPrefill={caps.canContinue}
                />
              );
            }
            return null; // tool messages are rendered inside the assistant's tool cards
          })}
        </div>
        {compare && (
          <div className="mx-auto w-full max-w-6xl px-4 pb-6">
            <CompareView
              replies={compare.replies}
              comparing={comparing?.groupId === compare.groupId ? comparing : undefined}
              busy={streaming}
              activeReplyId={messages[compare.anchorIndex + 1]?.id}
            />
          </div>
        )}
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
