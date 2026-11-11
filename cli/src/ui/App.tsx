// The full screen: header, transcript, input (or a permission prompt / the model picker), footer.
// The agent itself lives in AgentSession; this only shows it and routes keys.

import { Box, Text, useStdout } from "ink";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LiveState } from "../../../src/engine/runner";
import type { Message } from "../../../src/engine/types";
import type { SessionUi } from "../agent/session";
import type { ModelRef } from "../config/state";
import { INIT_PROMPT } from "../instructions/load";
import type { ListedRule } from "../permissions/gate";
import { Footer } from "./Footer";
import { Input } from "./Input";
import { useKeys } from "./keys";
import { seg, truncate, type Line } from "./lines";
import { ModelPicker, choiceName, type ModelChoice } from "./ModelPicker";
import { PermissionPrompt } from "./PermissionPrompt";
import { PermissionsView } from "./PermissionsView";
import type { OpenPrompt, PromptBridge } from "./promptBridge";
import { ACCENT, GLYPH } from "./theme";
import { Transcript, firstRow, transcriptLines, type Entry } from "./Transcript";

export type { ModelChoice } from "./ModelPicker";

/** What the screen needs of an AgentSession. */
export interface SessionLike {
  send(text: string, ui: SessionUi): Promise<void>;
  stop(): void;
  setModel(m: ModelRef): void;
  dispose(): Promise<void>;
  /** Warnings from loading project instructions (shown when a fresh session starts). */
  readonly instructionWarnings?: string[];
}

export interface AppProps {
  folder: string;
  models: ModelChoice[];
  initialModel: ModelRef;
  /** A new session in the folder (at start and on /new). */
  createSession(model: ModelRef): SessionLike;
  prompts: PromptBridge;
  /** The model's context window, when known. */
  contextLimit(model: ModelRef): number | undefined;
  onModelChange?(m: ModelRef): void;
  /** /exit or Ctrl+C twice. */
  onExit(): void;
  /** Shown once at the start (config warnings). */
  notices?: string[];
  /** Shown when they arrive (MCP servers that failed to start). */
  laterNotices?: Promise<string[]>;
  /** `/permissions`: the gate's active rules, and removing a saved one. */
  permissions?: { list(): ListedRule[]; remove(rule: ListedRule): Promise<void> };
}

const CTRL_C_MS = 2000;
const WHEEL_LINES = 3;
/** Header, three rules and the footer, plus one spare row so Ink never treats the frame as overflowing. */
const CHROME_ROWS = 6;

export const HELP = [
  "Commands:",
  "  /model   choose the model",
  "  /new     start a fresh session in this folder",
  "  /init    write an AGENTS.md for this project",
  "  /permissions  show the permission rules; remove saved ones",
  "  /help    show this help",
  "  /exit    quit",
  "Keys:",
  "  Enter send · Ctrl+J or a trailing \\ adds a line · Esc stops the reply",
  "  PgUp/PgDn or the mouse wheel scroll · Tab shows thinking and diffs",
  "  Ctrl+C twice quits · hold Shift to select text with the mouse",
].join("\n");

let nextId = 0;
const newId = () => `e${++nextId}`;
const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

/** A copy the screen can keep: the runner keeps changing the message it reports. */
const snapshot = (m: Message): Message => ({ ...m, parts: m.parts.map((p) => ({ ...p })), ...(m.meta ? { meta: { ...m.meta } } : {}) });

function liveText(live: LiveState | undefined): string {
  const p = live?.progress;
  if (p && p.total > 0) return `Reading the prompt ${Math.floor((p.processed / p.total) * 100)}%`;
  return `Working${GLYPH.ellipsis}`;
}

function useScreenSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const read = () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const onResize = () => setSize(read());
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stdout]);
  return size;
}

export function App(props: AppProps) {
  const { folder, models, prompts, contextLimit, onExit } = props;
  const { columns, rows } = useScreenSize();
  const width = Math.max(20, columns - 2);

  const [model, setModel] = useState(props.initialModel);
  const session = useRef<SessionLike | null>(null);
  if (!session.current) session.current = props.createSession(props.initialModel);
  /** Bumped by /new: callbacks from an older session's turn are ignored. */
  const generation = useRef(0);

  const [entries, setEntries] = useState<Entry[]>(() => (props.notices ?? []).map((text) => ({ kind: "notice", id: newId(), text, tone: "warn" })));
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<LiveState | undefined>(undefined);
  const [top, setTop] = useState<number | null>(null);
  const [details, setDetails] = useState(false);
  const [prompt, setPrompt] = useState<OpenPrompt | undefined>(() => prompts.current);
  const [picker, setPicker] = useState(false);
  /** `/permissions` open: the rules it lists. */
  const [permsView, setPermsView] = useState<ListedRule[] | undefined>(undefined);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [inputRows, setInputRows] = useState(1);
  const [overlayRows, setOverlayRows] = useState(1);
  const ctrlC = useRef(0);
  const hintTimer = useRef<NodeJS.Timeout | undefined>(undefined);

  // A permission prompt takes over from the model picker (so it has the keys and Esc still stops).
  useEffect(
    () =>
      prompts.subscribe((p) => {
        setPrompt(p);
        if (p) {
          setPicker(false);
          setPermsView(undefined);
        }
      }),
    [prompts],
  );
  useEffect(() => () => clearTimeout(hintTimer.current), []);

  const addNotice = useCallback((text: string, tone: "info" | "warn" | "error" = "info") => {
    setEntries((es) => [...es, { kind: "notice", id: newId(), text, tone }]);
  }, []);

  useEffect(() => {
    let live = true;
    props.laterNotices?.then(
      (list) => live && list.forEach((t) => addNotice(t, "warn")),
      () => {},
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const upsert = useCallback((m: Message) => {
    const e: Entry = { kind: "assistant", id: m.id, msg: snapshot(m) };
    setEntries((es) => {
      const i = es.findIndex((x) => x.kind === "assistant" && x.id === m.id);
      if (i < 0) return [...es, e];
      const next = es.slice();
      next[i] = e;
      return next;
    });
  }, []);

  /** Sends `text` as a user turn; `shown` (default `text`) is what the transcript shows for it. */
  const send = (text: string, shown: string = text) => {
    const gen = generation.current;
    const mine = () => gen === generation.current;
    setEntries((es) => [...es, { kind: "user", id: newId(), text: shown }]);
    setTop(null);
    setBusy(true);
    const ui: SessionUi = {
      onAssistant: (m) => mine() && upsert(m),
      onToolMessage: () => {},
      onLive: (l) => mine() && setLive({ ...l }),
      onNotice: (t) => mine() && addNotice(t, "warn"),
    };
    session.current!
      .send(text, ui)
      .catch((e: unknown) => mine() && addNotice(`Error: ${e instanceof Error ? e.message : String(e)}`, "error"))
      .finally(() => {
        if (!mine()) return;
        setBusy(false);
        setLive(undefined);
      });
  };

  const freshSession = () => {
    const old = session.current;
    generation.current++;
    void old?.dispose().catch(() => {});
    session.current = props.createSession(model);
    setEntries((session.current.instructionWarnings ?? []).map((text) => ({ kind: "notice", id: newId(), text, tone: "warn" })));
    setBusy(false);
    setLive(undefined);
    setTop(null);
  };

  const onSubmit = (raw: string): boolean => {
    const text = raw.trim();
    const cmd = /^\/(\w+)$/.exec(text)?.[1]?.toLowerCase();
    if (cmd) {
      if (cmd === "init") {
        // Temporary: Task 7's command registry takes this over.
        if (busy) {
          addNotice("A reply is still running: wait for it, or press Esc to stop it.", "warn");
          return false;
        }
        send(INIT_PROMPT, "/init");
      } else if (cmd === "exit" || cmd === "quit") onExit();
      else if (cmd === "new") freshSession();
      else if (cmd === "model") setPicker(true);
      // Temporary: Task 7's command registry takes this over.
      else if (cmd === "permissions") {
        if (props.permissions) setPermsView(props.permissions.list());
        else addNotice("Permission rules aren't available here.", "warn");
      }
      else if (cmd === "help") addNotice(HELP);
      else addNotice(`Unknown command /${cmd}. Type /help for the list.`, "warn");
      return true;
    }
    if (busy) {
      addNotice("A reply is still running: wait for it, or press Esc to stop it.", "warn");
      return false;
    }
    send(raw.replace(/\s+$/, ""));
    return true;
  };

  const pick = (ref: ModelRef) => {
    setPicker(false);
    if (same(ref, model)) return;
    setModel(ref);
    session.current!.setModel(ref);
    props.onModelChange?.(ref);
    const c = models.find((m) => same(m.ref, ref));
    addNotice(`Model: ${c ? choiceName(c) : ref.modelId}`);
  };

  // ---- layout and scrolling ----
  const overlay = picker || permsView !== undefined;
  const bottomRows = prompt || overlay ? overlayRows : inputRows;
  const viewH = Math.max(1, rows - CHROME_ROWS - bottomRows);
  const lines = useMemo(() => {
    const ls = transcriptLines(entries, width, details);
    const status: Line[] = busy && !prompt ? [[seg(`${liveText(live)}  Esc to stop`, { dim: true })]] : [];
    return [...ls, ...status];
  }, [entries, width, details, busy, prompt, live]);
  const total = useRef(0);
  total.current = lines.length;

  const scroll = (delta: number) => {
    setTop((t) => {
      const bottom = Math.max(0, total.current - viewH);
      const next = Math.max(0, Math.min(bottom, firstRow(total.current, viewH, t) + delta));
      return next >= bottom ? null : next;
    });
  };

  useKeys((k) => {
    if (k.kind === "ctrlc") {
      const now = Date.now();
      if (now - ctrlC.current <= CTRL_C_MS) {
        onExit();
        return;
      }
      ctrlC.current = now;
      setHint("Press Ctrl+C again to exit");
      clearTimeout(hintTimer.current);
      hintTimer.current = setTimeout(() => setHint(undefined), CTRL_C_MS);
      return;
    }
    if (overlay && !prompt) return;
    if (k.kind === "escape") session.current!.stop();
    // While a permission prompt is open, PgUp/PgDn scroll its detail instead.
    else if (k.kind === "pageup" && !prompt) scroll(-(viewH - 1));
    else if (k.kind === "pagedown" && !prompt) scroll(viewH - 1);
    else if (k.kind === "wheelup") scroll(-WHEEL_LINES);
    else if (k.kind === "wheeldown") scroll(WHEEL_LINES);
    else if (k.kind === "tab" && !prompt) setDetails((d) => !d);
  });

  const used = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind === "assistant" && e.msg.meta?.tokensIn) return e.msg.meta.tokensIn + (e.msg.meta.tokensOut ?? 0);
    }
    return undefined;
  }, [entries]);

  const choice = models.find((m) => same(m.ref, model));
  const modelLabel = choice?.label ?? model.modelId;
  const rule = <Text dimColor>{GLYPH.rule.repeat(columns)}</Text>;
  const scrolled = top !== null && firstRow(lines.length, viewH, top) < Math.max(0, lines.length - viewH);

  return (
    <Box flexDirection="column" width={columns}>
      <Box paddingX={1} justifyContent="space-between" width={columns}>
        <Text wrap="truncate">
          <Text color={ACCENT} bold>
            ZeeChat
          </Text>
          {"  "}
          {truncate(folder, Math.max(10, width - modelLabel.length - 12))}
        </Text>
        <Text>{modelLabel}</Text>
      </Box>
      {rule}
      <Box paddingX={1}>
        <Transcript lines={lines} height={viewH} top={top} width={width} />
      </Box>
      {rule}
      <Box paddingX={1} flexDirection="column">
        {prompt && (
          <PermissionPrompt
            key={prompt.id}
            request={prompt.request}
            width={width}
            onAnswer={(a) => prompt.answer(a)}
            maxRows={Math.max(8, rows - CHROME_ROWS - 1)}
            onRows={setOverlayRows}
          />
        )}
        {picker && !prompt && (
          <ModelPicker
            models={models}
            current={model}
            width={width}
            maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 6))}
            onPick={pick}
            onCancel={() => setPicker(false)}
            onRows={setOverlayRows}
          />
        )}
        {permsView && !prompt && !picker && (
          <PermissionsView
            rules={permsView}
            width={width}
            maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 4))}
            onRemove={(r) => {
              const p = props.permissions;
              if (!p) return;
              void p.remove(r).then(
                () => setPermsView((v) => (v ? p.list() : v)),
                (e: unknown) => addNotice(`Couldn't remove the rule: ${e instanceof Error ? e.message : String(e)}`, "error"),
              );
            }}
            onClose={() => setPermsView(undefined)}
            onRows={setOverlayRows}
          />
        )}
        <Box display={prompt || overlay ? "none" : "flex"}>
          <Input
            active={!prompt && !overlay}
            width={width}
            onSubmit={onSubmit}
            onRows={setInputRows}
            maxRows={Math.max(1, Math.min(10, rows - CHROME_ROWS - 4))}
            placeholder="Ask anything, or type /help"
          />
        </Box>
      </Box>
      {rule}
      <Box paddingX={1}>
        <Footer width={width} used={used} limit={contextLimit(model)} hint={hint ?? (scrolled ? "Scrolled up · PgDn to follow" : undefined)} />
      </Box>
    </Box>
  );
}
