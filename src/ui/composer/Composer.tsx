import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { ArrowUp, BookOpen, Paperclip, PenLine, Plus, SlidersHorizontal, Square, X } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { filesFromDataTransfer, partsFromFiles, partsFromPaths, pickFiles, sourcePathOf } from "../../engine/attachments";
import { estimateTokens } from "../../engine/context";
import { fileAsText } from "../../engine/providers/common";
import type { Part } from "../../engine/types";
import { cn } from "../../lib/cn";
import { chatCapabilities, useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useKnowledge } from "../../stores/knowledge";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { MenuItem, Popover } from "../common/Popover";
import { Tooltip } from "../common/Tooltip";
import { AttachmentChip } from "./AttachmentChip";
import { CompareButton, CompareChips } from "./ComparePicker";
import { ContextMeter } from "./ContextMeter";
import { KnowledgeChips, KnowledgePopover } from "./KnowledgePopover";
import { MicButton } from "./MicButton";
import { ThinkPicker } from "./ThinkPicker";
import { ToolsPopover } from "./ToolsPopover";
import { useContextUsage } from "./useContextUsage";

const MAX_ROWS = 8;
/** An attached file using more than this share of the prompt budget is offered "Index instead of pasting". */
const LARGE_ATTACHMENT_SHARE = 0.5;

type FilePart = Extract<Part, { type: "file" }>;

export interface ComposerProps {
  /** Text to prefill (e.g. from a suggestion chip). Applied whenever it changes. */
  prefill?: { text: string; nonce: number };
  autoFocus?: boolean;
}

export function Composer({ prefill, autoFocus = true }: ComposerProps) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Part[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [plusOpen, setPlusOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  /** File parts being moved into a temporary knowledge base. */
  const [indexing, setIndexing] = useState<Part[]>([]);
  const [dragging, setDragging] = useState(false);
  /** "Start reply with…": text the reply must begin with (assistant prefill), when the provider can continue. */
  const [replyStartOn, setReplyStartOn] = useState(false);
  const [replyStart, setReplyStart] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null);
  const plusBtn = useRef<HTMLButtonElement>(null);
  const toolsBtn = useRef<HTMLButtonElement>(null);
  const knowledgeBtn = useRef<HTMLButtonElement>(null);

  const streaming = useChat((s) => s.streaming);
  const sendWithEnter = useSettings((s) => s.settings.sendWithEnter);
  const canSend = !streaming && (text.trim().length > 0 || attachments.length > 0);
  const context = useContextUsage(text, attachments);
  const activeId = useChat((s) => s.activeId);
  const providers = useProviders((s) => s.providers);
  const conversations = useConversations((s) => s.items);
  const attachedKbs = useKnowledge((s) => s.chatKbIds.length);
  useEffect(() => {
    if (!useKnowledge.getState().loaded) void useKnowledge.getState().load();
  }, []);
  useEffect(() => {
    void useKnowledge.getState().syncChat(activeId);
  }, [activeId]);
  const budget = context?.usage?.budget;
  const largeFiles = useMemo(
    () =>
      budget
        ? attachments.filter((p): p is FilePart => p.type === "file" && !indexing.includes(p) && estimateTokens(fileAsText(p)) > budget * LARGE_ATTACHMENT_SHARE)
        : [],
    [attachments, budget, indexing],
  );
  /** "Index instead of pasting": the file goes into a temporary knowledge base attached to this chat. */
  const indexInstead = async (part: FilePart) => {
    setIndexing((xs) => [...xs, part]);
    try {
      await useKnowledge.getState().indexAttachment(part, sourcePathOf(part));
      setAttachments((a) => a.filter((x) => x !== part));
    } catch (e) {
      setErrors([e instanceof Error ? e.message : String(e)]);
    } finally {
      setIndexing((xs) => xs.filter((x) => x !== part));
    }
  };
  // Recomputed when the chat or its provider changes.
  const canPrefill = useMemo(() => chatCapabilities(activeId).canContinue, [activeId, providers, conversations]);

  useEffect(() => {
    if (prefill) {
      setText(prefill.text);
      textarea.current?.focus();
    }
  }, [prefill]);

  useEffect(() => {
    if (autoFocus) textarea.current?.focus();
  }, [autoFocus]);

  // auto-grow
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = "auto";
    const line = 24;
    el.style.height = `${Math.min(el.scrollHeight, line * MAX_ROWS + 8)}px`;
  }, [text]);

  const addResult = useCallback((r: { parts: Part[]; errors: string[] }) => {
    if (r.parts.length) setAttachments((a) => [...a, ...r.parts]);
    if (r.errors.length) setErrors(r.errors);
  }, []);

  // Native drag & drop from Explorer arrives through Tauri's webview events (paths, not File objects).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        // The event is window-wide: while another page shows (a project takes its own drops), ignore it.
        if (useUi.getState().view !== "chat") return;
        const p = event.payload;
        if (p.type === "over" || p.type === "enter") setDragging(true);
        else if (p.type === "leave") setDragging(false);
        else if (p.type === "drop") {
          setDragging(false);
          void partsFromPaths(p.paths).then(addResult);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [addResult]);

  const submit = async () => {
    if (!canSend) return;
    const t = text;
    const a = attachments;
    const prefill = canPrefill && replyStartOn ? replyStart.trim() : "";
    setText("");
    setAttachments([]);
    setErrors([]);
    if (prefill) {
      setReplyStart("");
      setReplyStartOn(false);
    }
    let sent = false;
    try {
      sent = prefill ? await useChat.getState().send(t, a, { prefill }) : await useChat.getState().send(t, a);
    } catch (e) {
      setErrors([e instanceof Error ? e.message : String(e)]);
    }
    // Nothing was sent (no provider, DB failure, …): put the draft back rather than losing it.
    if (!sent) {
      setText((cur) => cur || t);
      setAttachments((cur) => (cur.length ? cur : a));
      if (prefill) {
        setReplyStart(prefill);
        setReplyStartOn(true);
      }
    }
    textarea.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter") return;
    // Enter during IME composition (CJK input) confirms the candidate; it must not send.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const plainEnter = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    const modEnter = e.ctrlKey || e.metaKey;
    if ((sendWithEnter && plainEnter) || (!sendWithEnter && modEnter)) {
      e.preventDefault();
      void submit();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = filesFromDataTransfer(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      void partsFromFiles(files).then(addResult);
    }
  };

  return (
    <div className="relative">
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl border-2 border-dashed border-line-strong bg-main/80 text-sm text-secondary">
          Drop files to attach
        </div>
      )}
      <div
        className={cn(
          "flex flex-col rounded-3xl border border-line bg-elevated shadow-sm transition-shadow focus-within:shadow-md",
          dragging && "opacity-60",
        )}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const files = filesFromDataTransfer(e.dataTransfer);
          if (files.length) void partsFromFiles(files).then(addResult);
        }}
      >
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-4 pt-3">
            {attachments.map((p, i) => (
              <AttachmentChip key={i} part={p} onRemove={() => setAttachments((a) => a.filter((_, j) => j !== i))} />
            ))}
          </div>
        )}
        <KnowledgeChips />
        <CompareChips />
        {largeFiles.map((p) => (
          <div key={`large-${attachments.indexOf(p)}`} className="mx-4 mt-2 flex items-center gap-2 rounded-xl bg-hover px-3 py-2 text-xs text-secondary">
            <span className="min-w-0 flex-1">
              <span className="font-medium text-primary">{p.name}</span> would use about {estimateTokens(fileAsText(p)).toLocaleString()} tokens,{" "}
              {Math.round((estimateTokens(fileAsText(p)) / (budget ?? 1)) * 100)}% of the context. Index it to search the relevant parts instead.
            </span>
            <button
              type="button"
              onClick={() => void indexInstead(p)}
              className="shrink-0 rounded-full border border-line-strong px-2.5 py-1 text-primary hover:bg-main"
            >
              Index instead of pasting
            </button>
          </div>
        ))}
        {canPrefill && replyStartOn && (
          <div className="flex items-center gap-2 px-5 pt-3 text-sm">
            <PenLine className="h-3.5 w-3.5 shrink-0 text-tertiary" />
            <input
              aria-label="Start reply with"
              placeholder="Start reply with…"
              value={replyStart}
              onChange={(e) => setReplyStart(e.target.value)}
              className="selectable min-w-0 flex-1 bg-transparent text-secondary outline-none placeholder:text-tertiary"
            />
            <button
              type="button"
              aria-label="Remove reply start"
              onClick={() => {
                setReplyStartOn(false);
                setReplyStart("");
                textarea.current?.focus();
              }}
              className="flex h-6 w-6 items-center justify-center rounded-full text-tertiary hover:bg-hover hover:text-primary"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        <textarea
          ref={textarea}
          aria-label="Message"
          placeholder="Ask anything"
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="selectable max-h-[200px] w-full resize-none bg-transparent px-5 pt-3.5 pb-1 text-base text-primary outline-none placeholder:text-tertiary"
        />
        <div className="flex items-center gap-1 px-3 pb-2.5 pt-1">
          <Tooltip label="Attach files">
            <button
              ref={plusBtn}
              type="button"
              aria-label="Add attachment"
              onClick={() => setPlusOpen(true)}
              className="flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-hover"
            >
              <Plus className="h-5 w-5" />
            </button>
          </Tooltip>
          <button
            ref={toolsBtn}
            type="button"
            aria-label="Tools"
            onClick={() => setToolsOpen(true)}
            className="flex h-9 items-center gap-1.5 rounded-full px-3 text-sm text-primary hover:bg-hover"
          >
            <SlidersHorizontal className="h-4 w-4" /> Tools
          </button>
          <button
            ref={knowledgeBtn}
            type="button"
            aria-label="Knowledge"
            onClick={() => setKnowledgeOpen(true)}
            className={cn("flex h-9 items-center gap-1.5 rounded-full px-3 text-sm text-primary hover:bg-hover", attachedKbs > 0 && "bg-hover")}
          >
            <BookOpen className="h-4 w-4" /> Knowledge{attachedKbs > 0 ? ` · ${attachedKbs}` : ""}
          </button>
          <ThinkPicker />
          <CompareButton />
          {canPrefill && (
            <Tooltip label="Start the reply with your own words">
              <button
                type="button"
                aria-label="Start reply with"
                aria-pressed={replyStartOn}
                onClick={() => setReplyStartOn((on) => !on)}
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-hover",
                  replyStartOn && "bg-hover",
                )}
              >
                <PenLine className="h-4 w-4" />
              </button>
            </Tooltip>
          )}
          <div className="flex-1" />
          {context && <ContextMeter data={context} />}
          <MicButton
            onTranscript={(t) => {
              setText((cur) => (cur.trim() ? `${cur.replace(/\s+$/, "")} ${t}` : t));
              textarea.current?.focus();
            }}
            onError={(m) => setErrors([m])}
          />
          {streaming ? (
            <Tooltip label="Stop">
              <button
                type="button"
                aria-label="Stop generating"
                onClick={() => useChat.getState().stop()}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-accent-fg hover:opacity-90"
              >
                <Square className="h-4 w-4 fill-current" />
              </button>
            </Tooltip>
          ) : (
            <Tooltip label={sendWithEnter ? "Send (Enter)" : "Send (Ctrl+Enter)"}>
              <button
                type="button"
                aria-label="Send message"
                disabled={!canSend}
                onClick={() => void submit()}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-30"
              >
                <ArrowUp className="h-5 w-5" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      {errors.length > 0 && (
        <div className="mt-1.5 flex items-start justify-between gap-2 rounded-lg px-2 text-xs text-danger">
          <span>{errors.join(" · ")}</span>
          <button type="button" className="underline" onClick={() => setErrors([])}>
            dismiss
          </button>
        </div>
      )}
      <Popover open={plusOpen} onClose={() => setPlusOpen(false)} anchor={plusBtn.current} side="top" role="menu" ariaLabel="Attach">
        <MenuItem
          icon={<Paperclip />}
          onSelect={() => {
            setPlusOpen(false);
            void pickFiles().then(addResult);
          }}
        >
          Upload files or images
        </MenuItem>
      </Popover>
      <ToolsPopover open={toolsOpen} onClose={() => setToolsOpen(false)} anchor={toolsBtn.current} />
      <KnowledgePopover open={knowledgeOpen} onClose={() => setKnowledgeOpen(false)} anchor={knowledgeBtn.current} />
    </div>
  );
}
