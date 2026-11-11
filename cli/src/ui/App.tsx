// The full screen: header, transcript, input (or a permission prompt / the model picker), footer.
// The agent itself lives in AgentSession; this only shows it and routes keys.

import { Box, useStdout } from "ink";
import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LiveState } from "../../../src/engine/runner";
import type { Message, Part } from "../../../src/engine/types";
import type { SendOptions, SessionUi } from "../agent/session";
import { builtinCommands, findCommand, helpText, parseCommandLine, resolveModel, type CommandCtx, type CommandDef } from "../commands/registry";
import { expandTemplate } from "../commands/template";
import type { ModelRef } from "../config/state";
import type { HostClient } from "../host/client";
import { findMentions } from "../mentions/resolve";
import type { ListedRule } from "../permissions/gate";
import { forgetFiles, mentionText } from "./FilePicker";
import { Footer } from "./Footer";
import type { GitInfo } from "./gitStatus";
import { Header } from "./Header";
import { Input } from "./Input";
import { useKeys } from "./keys";
import { Muted, seg, wrapLine, type Line } from "./lines";
import { ModelPicker, choiceName, type ModelChoice } from "./ModelPicker";
import { PermissionPrompt } from "./PermissionPrompt";
import { PermissionsView } from "./PermissionsView";
import type { OpenPrompt, PromptBridge } from "./promptBridge";
import { useTicker } from "./Spinner";
import { useGlyphs, type Glyphs } from "./theme";
import { Transcript, expandableBlocks, firstRow, focusedRow, transcriptLines, type Entry, type ThinkingMode } from "./Transcript";
import { welcomeLines } from "./Welcome";

export type { ModelChoice } from "./ModelPicker";

/** What the screen needs of an AgentSession. */
export interface SessionLike {
  /** `opts.model`: the model for this one turn only. */
  send(text: string, ui: SessionUi, opts?: SendOptions): Promise<void>;
  /** A custom command's `` !`command` ``: the shell tool, asking first; its output or the denial text. */
  runShell?(command: string): Promise<string>;
  stop(): void;
  setModel(m: ModelRef): void;
  dispose(): Promise<void>;
  /** Warnings from loading project instructions (shown when a fresh session starts). */
  readonly instructionWarnings?: string[];
  /** The project instruction files in effect (the welcome view lists them). */
  readonly instructionFiles?: string[];
  /** `@file` mentions resolved for a turn on `model` (default: the session's); see resolveMentions. */
  attach?(paths: string[], model?: ModelRef): Promise<{ parts: Part[]; notices: string[]; labels: string[] }>;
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
  /** The slash commands: built-ins and custom ones (default: the built-ins). */
  commands?: CommandDef[];
  /**
   * A template's `@path`: the file's text to inline. Default: the session's `attach` (text inlined,
   * images attached to the turn), or left as written when the session can't attach.
   */
  readMention?(p: string): Promise<string>;
  /** The `@` file picker's source: the folder, the host for `fs_glob`, and what read rules hide. */
  files?: { root: string; host: Pick<HostClient, "invoke">; hidden?(abs: string): boolean };
  /** The folder's git branch and state for the header, read at start and after each turn. */
  gitStatus?(): Promise<GitInfo | undefined>;
  /** The welcome view's extras: settings-file providers, and the MCP servers once started. */
  welcome?: { providers: number; mcp?: Promise<string[]> };
  /** `tui.show_thinking`: how thinking blocks start out (default collapsed). */
  showThinking?: ThinkingMode;
}

/** Phase 1 has one agent. */
const AGENT = "build";

const CTRL_C_MS = 2000;
const WHEEL_LINES = 3;
/** Header, three rules and the footer, plus one spare row so Ink never treats the frame as overflowing. */
const CHROME_ROWS = 6;

/** /help with only the built-in commands. */
export const HELP = helpText(builtinCommands());
const BUSY = "A reply is still running: wait for it, or press Esc to stop it.";

let nextId = 0;
const newId = () => `e${++nextId}`;
const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

/** A copy the screen can keep: the runner keeps changing the message it reports. */
const snapshot = (m: Message): Message => ({ ...m, parts: m.parts.map((p) => ({ ...p })), ...(m.meta ? { meta: { ...m.meta } } : {}) });

function liveText(live: LiveState | undefined, g: Glyphs): string {
  const p = live?.progress;
  if (p && p.total > 0) return `Reading the prompt ${Math.floor((p.processed / p.total) * 100)}%`;
  return `Working${g.ellipsis}`;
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
  const g = useGlyphs();
  const thinking = props.showThinking ?? "collapsed";

  const [model, setModel] = useState(props.initialModel);
  const session = useRef<SessionLike | null>(null);
  if (!session.current) session.current = props.createSession(props.initialModel);
  /** Bumped by /new: callbacks from an older session's turn are ignored. */
  const generation = useRef(0);

  const [entries, setEntries] = useState<Entry[]>(() => (props.notices ?? []).map((text) => ({ kind: "notice", id: newId(), text, tone: "warn" })));
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<LiveState | undefined>(undefined);
  const [top, setTop] = useState<number | null>(null);
  /** Expandable blocks Tab flipped, and the one with the focus marker (Up/Down). */
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const [focus, setFocus] = useState<string | undefined>(undefined);
  /** The input box is empty (Up/Down then move the focus). */
  const inputEmpty = useRef(true);
  const [git, setGit] = useState<GitInfo | undefined>(undefined);
  const [mcpNames, setMcpNames] = useState<string[]>([]);
  /** When each shell call started and ended (for its elapsed seconds), and how many still run. */
  const shellTimes = useRef(new Map<string, { start: number; end?: number }>());
  const [shellsRunning, setShellsRunning] = useState(0);
  const tick = useTicker(shellsRunning > 0, 1000);
  const [prompt, setPrompt] = useState<OpenPrompt | undefined>(() => prompts.current);
  const [picker, setPicker] = useState(false);
  /** `/permissions` open: the rules it lists. */
  const [permsView, setPermsView] = useState<ListedRule[] | undefined>(undefined);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [inputRows, setInputRows] = useState(1);
  const [overlayRows, setOverlayRows] = useState(1);
  /** The command palette is open (it has Esc and Tab). */
  const [palette, setPalette] = useState(false);
  const commands = useMemo(() => props.commands ?? builtinCommands(), [props.commands]);
  /** Counts Esc presses: a custom command stopped while its `!`commands run sends nothing. */
  const stops = useRef(0);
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

  const onInputEmpty = useCallback((empty: boolean) => {
    inputEmpty.current = empty;
  }, []);

  const addNotice = useCallback((text: string, tone: "info" | "warn" | "error" = "info") => {
    setEntries((es) => [...es, { kind: "notice", id: newId(), text, tone }]);
  }, []);

  const refreshGit = useCallback(() => {
    props.gitStatus?.().then(setGit, () => setGit(undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let live = true;
    props.laterNotices?.then(
      (list) => live && list.forEach((t) => addNotice(t, "warn")),
      () => {},
    );
    props.welcome?.mcp?.then(
      (names) => live && setMcpNames(names),
      () => {},
    );
    refreshGit();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Notes when shell calls start and end; `closeAll`: the turn is over, so none still runs. */
  const trackShells = useCallback((m: Message | undefined, closeAll = false) => {
    const times = shellTimes.current;
    const now = Date.now();
    for (const p of m?.parts ?? []) {
      if (p.type !== "tool_call" || p.name !== "shell") continue;
      const t = times.get(p.id);
      if (p.status === "running" || p.status === "pending") {
        if (!t) times.set(p.id, { start: now });
      } else if (t && t.end === undefined) t.end = now;
    }
    if (closeAll) for (const t of times.values()) t.end ??= now;
    let n = 0;
    for (const t of times.values()) if (t.end === undefined) n++;
    setShellsRunning(n);
  }, []);

  const upsert = useCallback((m: Message) => {
    trackShells(m);
    const e: Entry = { kind: "assistant", id: m.id, msg: snapshot(m) };
    setEntries((es) => {
      const i = es.findIndex((x) => x.kind === "assistant" && x.id === m.id);
      if (i < 0) return [...es, e];
      const next = es.slice();
      next[i] = e;
      return next;
    });
  }, [trackShells]);

  /** A turn is over: the screen is idle again, a stopped turn says so, and the header's git rereads. */
  const endTurn = (stopped: boolean) => {
    setBusy(false);
    setLive(undefined);
    if (stopped) setEntries((es) => [...es, { kind: "stopped", id: newId() }]);
    trackShells(undefined, true);
    refreshGit();
  };

  /** Shows `shown` as the user's line and marks the screen busy; returns the line's id. */
  const startUserTurn = (shown: string): string => {
    const id = newId();
    setEntries((es) => [...es, { kind: "user", id, text: shown }]);
    setTop(null);
    setBusy(true);
    return id;
  };

  /** Adds `📎` lines under the user line `id`. */
  const showAttachments = (id: string, labels: string[]) => {
    if (!labels.length) return;
    setEntries((es) => es.map((e) => (e.kind === "user" && e.id === id ? { ...e, attachments: [...(e.attachments ?? []), ...labels] } : e)));
  };

  /**
   * Resolves `paths` (`@file` mentions) for the user line `id` with the session's `attach`: shows
   * an attachment line for each attached part and a notice for each one left out.
   */
  const attachFor = async (id: string, paths: string[], mine: () => boolean, model?: ModelRef): Promise<Part[]> => {
    const s = session.current!;
    if (!paths.length || !s.attach) return [];
    const r = await (model ? s.attach(paths, model) : s.attach(paths));
    if (!mine()) return [];
    showAttachments(id, r.labels);
    r.notices.forEach((n) => addNotice(n, "warn"));
    return r.parts;
  };

  /** Sends `text` as a user turn; `shown` (default `text`) is what the transcript shows for it. */
  const send = (text: string, shown: string = text, opts?: SendOptions) => {
    startUserTurn(shown);
    turn(text, generation.current, opts);
  };

  /** A message the user typed: its `@file` mentions are attached first (asking where needed). */
  const sendTyped = async (text: string) => {
    const paths = findMentions(text);
    if (!paths.length || !session.current!.attach) return send(text);
    const gen = generation.current;
    const stopped = stops.current;
    const mine = () => gen === generation.current;
    const id = startUserTurn(text);
    let attachments: Part[] = [];
    try {
      attachments = await attachFor(id, paths, mine);
    } catch (e) {
      if (mine()) addNotice(`Couldn't attach the mentioned files: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
    if (!mine()) return;
    if (stopped !== stops.current) {
      endTurn(true);
      return;
    }
    turn(text, gen, attachments.length ? { attachments } : undefined, stopped);
  };

  /**
   * Runs the turn for a user line already shown (`gen`: the session it was started in; `stopsAt`:
   * the Esc count when the turn began, so a stop shows as `⊘ Stopped`).
   */
  const turn = (text: string, gen: number, opts?: SendOptions, stopsAt = stops.current) => {
    const mine = () => gen === generation.current;
    if (!mine()) return;
    const ui: SessionUi = {
      onAssistant: (m) => mine() && upsert(m),
      onToolMessage: () => {},
      onLive: (l) => mine() && setLive({ ...l }),
      onNotice: (t) => mine() && addNotice(t, "warn"),
    };
    const s = session.current!;
    (opts ? s.send(text, ui, opts) : s.send(text, ui))
      .catch((e: unknown) => mine() && addNotice(`Error: ${e instanceof Error ? e.message : String(e)}`, "error"))
      .finally(() => {
        if (mine()) endTurn(stops.current !== stopsAt);
      });
  };

  const freshSession = () => {
    const old = session.current;
    generation.current++;
    void old?.dispose().catch(() => {});
    session.current = props.createSession(model);
    // The file picker lists the folder afresh in a new session.
    if (props.files) forgetFiles(props.files.host);
    setEntries((session.current.instructionWarnings ?? []).map((text) => ({ kind: "notice", id: newId(), text, tone: "warn" })));
    setBusy(false);
    setLive(undefined);
    setTop(null);
    setFlipped(new Set());
    setFocus(undefined);
    shellTimes.current.clear();
    setShellsRunning(0);
  };

  /** A template's `` !`command` ``: run through the session's shell tool, shown as a tool line. */
  const shellForTemplate = async (command: string, mine: () => boolean): Promise<string> => {
    const id = newId();
    const call = { type: "tool_call" as const, id, name: "shell", args: { command } };
    const show = (part: Message["parts"][number]) =>
      mine() && upsert({ id, conversationId: "", role: "assistant", createdAt: Date.now(), parts: [part] });
    show({ ...call, status: "running" });
    const s = session.current!;
    let result: string;
    try {
      result = s.runShell ? await s.runShell(command) : "Error: shell commands can't run here.";
    } catch (e) {
      result = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    show({ ...call, status: result.startsWith("Error:") ? "error" : "done", result });
    return result;
  };

  /** A custom command: its template filled in (running its `!` commands first), sent as one turn. */
  const runTemplate = async (c: CommandDef, args: string) => {
    const gen = generation.current;
    const stopped = stops.current;
    const mine = () => gen === generation.current;
    const id = startUserTurn(args ? `/${c.name} ${args}` : `/${c.name}`);
    let model: ModelRef | undefined;
    if (c.model) {
      model = resolveModel(models, c.model);
      if (!model) addNotice(`/${c.name} asks for the model "${c.model}", which isn't available; using the current model.`, "warn");
    }
    /** Images a template's `@path` attached (text is inlined where the `@path` was). */
    const images: Part[] = [];
    const attachMention = async (p: string): Promise<string> => {
      if (stopped !== stops.current) return mentionText(p);
      const parts = await attachFor(id, [p], mine, model);
      const texts = parts.flatMap((x) => (x.type === "text" ? [x.text] : []));
      images.push(...parts.filter((x) => x.type !== "text"));
      return texts.length ? texts.join("\n") : mentionText(p);
    };
    let text: string | undefined;
    try {
      // The expanded text is sent as it is: never scanned again for mentions or commands.
      text = await expandTemplate(c.template ?? "", args, {
        folder,
        readMention: props.readMention ?? (session.current!.attach ? attachMention : async (p) => mentionText(p)),
        runShell: (cmd) => (stopped === stops.current ? shellForTemplate(cmd, mine) : Promise.resolve("The user stopped the command.")),
      });
    } catch (e) {
      if (mine()) addNotice(`/${c.name} failed: ${e instanceof Error ? e.message : String(e)}`, "error");
      text = undefined;
    }
    if (!mine()) return;
    if (text !== undefined && !text.trim() && stopped === stops.current) addNotice(`/${c.name} is empty.`, "warn");
    if (!text?.trim() || stopped !== stops.current) {
      endTurn(stopped !== stops.current);
      return;
    }
    const opts: SendOptions = { ...(model ? { model } : {}), ...(images.length ? { attachments: images } : {}) };
    turn(text, gen, Object.keys(opts).length ? opts : undefined, stopped);
  };

  const commandCtx: CommandCtx = {
    notice: addNotice,
    openModelPicker: () => setPicker(true),
    newSession: () => freshSession(),
    exit: () => onExit(),
    showPermissions: () => {
      if (props.permissions) setPermsView(props.permissions.list());
      else addNotice("Permission rules aren't available here.", "warn");
    },
    sendPrompt: (text, shown) => send(text, shown),
    commands,
  };

  const onSubmit = (raw: string): boolean => {
    const line = parseCommandLine(raw);
    if (line) {
      const c = findCommand(commands, line.name);
      if (!c) {
        addNotice(`Unknown command /${line.name}. Type /help for the list.`, "warn");
        return true;
      }
      if ((c.idle || c.template !== undefined) && busy) {
        addNotice(BUSY, "warn");
        return false;
      }
      const failed = (e: unknown) => addNotice(`/${c.name} failed: ${e instanceof Error ? e.message : String(e)}`, "error");
      try {
        if (c.run) void Promise.resolve(c.run(line.args, commandCtx)).catch(failed);
        else if (c.template !== undefined) void runTemplate(c, line.args);
      } catch (e) {
        failed(e);
      }
      return true;
    }
    if (busy) {
      addNotice(BUSY, "warn");
      return false;
    }
    void sendTyped(raw.replace(/\s+$/, ""));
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
  const choice = models.find((m) => same(m.ref, model));
  const modelLabel = choice?.label ?? model.modelId;
  const blocks = useMemo(() => expandableBlocks(entries, thinking), [entries, thinking]);
  // A new session's empty transcript shows the welcome view until the first message.
  const fresh = !entries.some((e) => e.kind === "user");
  const instructionFiles = useMemo(
    () =>
      session.current?.instructionFiles?.map((f) => {
        const rel = path.relative(folder, f);
        return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : f;
      }),
    // A new session (/new) rereads its instructions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.current, folder],
  );
  const welcome = useMemo(
    () =>
      fresh
        ? welcomeLines({ width, model: modelLabel, folder, extras: { instructions: instructionFiles ?? [], mcp: mcpNames, providers: props.welcome?.providers ?? 0 } }, g).flatMap((l) =>
            wrapLine(l, width),
          )
        : [],
    [fresh, width, modelLabel, folder, instructionFiles, mcpNames, props.welcome?.providers, g],
  );
  const lines = useMemo(() => {
    const now = Date.now();
    const elapsed = new Map<string, number>();
    for (const [id, t] of shellTimes.current) elapsed.set(id, Math.floor(((t.end ?? now) - t.start) / 1000));
    const ls = transcriptLines(entries, width, { thinking, flipped, ...(focus ? { focus } : {}), elapsed, frame: tick }, g);
    const status: Line[] = busy && !prompt ? [[seg(`${liveText(live, g)}  Esc to stop`, { dim: true })]] : [];
    return [...welcome, ...ls, ...status];
  }, [welcome, entries, width, thinking, flipped, focus, tick, busy, prompt, live, g]);
  const total = useRef(0);
  total.current = lines.length;

  // Keep the focused block in view.
  useEffect(() => {
    const row = focusedRow(lines);
    if (row < 0) return;
    const first = firstRow(lines.length, viewH, top);
    if (row < first) setTop(row);
    else if (row >= first + viewH) setTop(row - viewH + 1 >= Math.max(0, lines.length - viewH) ? null : row - viewH + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  /** Up/Down: the focus marker to the previous/next expandable block (Down past the last clears it). */
  const moveFocus = (dir: -1 | 1) => {
    if (!blocks.length) return;
    const i = focus ? blocks.indexOf(focus) : -1;
    if (i < 0) {
      if (dir < 0) setFocus(blocks[blocks.length - 1]);
      return;
    }
    const next = i + dir;
    setFocus(next >= blocks.length ? undefined : blocks[Math.max(0, next)]);
  };

  /** Tab: opens or closes the focused block (none focused: the latest one). */
  const toggleFocused = () => {
    const key = focus && blocks.includes(focus) ? focus : blocks[blocks.length - 1];
    if (!key) return;
    setFlipped((f) => {
      const next = new Set(f);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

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
    // Typing makes the box non-empty at once (its own report comes after this chunk's keys).
    if (k.kind === "text") inputEmpty.current = false;
    // The command palette and the file picker have Esc, Tab and Up/Down while open.
    if (palette && !prompt && (k.kind === "escape" || k.kind === "tab" || k.kind === "up" || k.kind === "down")) return;
    if (k.kind === "escape") {
      stops.current++;
      session.current!.stop();
    }
    // While a permission prompt is open, PgUp/PgDn scroll its detail instead.
    else if (k.kind === "pageup" && !prompt) scroll(-(viewH - 1));
    else if (k.kind === "pagedown" && !prompt) scroll(viewH - 1);
    else if (k.kind === "wheelup") scroll(-WHEEL_LINES);
    else if (k.kind === "wheeldown") scroll(WHEEL_LINES);
    else if (k.kind === "tab" && !prompt) toggleFocused();
    else if ((k.kind === "up" || k.kind === "down") && !prompt && inputEmpty.current) moveFocus(k.kind === "up" ? -1 : 1);
  });

  const used = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind === "assistant" && e.msg.meta?.tokensIn) return e.msg.meta.tokensIn + (e.msg.meta.tokensOut ?? 0);
    }
    return undefined;
  }, [entries]);

  const rule =<Muted role="border">{g.rule.repeat(columns)}</Muted>;
  const scrolled = top !== null && firstRow(lines.length, viewH, top) < Math.max(0, lines.length - viewH);

  return (
    <Box flexDirection="column" width={columns}>
      <Box paddingX={1} width={columns}>
        <Header width={width} folder={folder} model={modelLabel} agent={AGENT} {...(git ? { git } : {})} />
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
            commands={commands}
            onPalette={setPalette}
            onEmpty={onInputEmpty}
            {...(props.files ? { files: props.files } : {})}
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
