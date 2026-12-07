// The full screen: header, transcript, input (or a permission prompt / the model picker), footer.
// The agent itself lives in AgentSession; this only shows it and routes keys.

import { Box, useStdout } from "ink";
import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { LiveState } from "../../../src/engine/runner";
import type { Message, Part } from "../../../src/engine/types";
import type { SendOptions, SessionUi } from "../agent/session";
import { builtinAgents, primaryAgents, type AgentDef } from "../agents/registry";
import { builtinCommands, findCommand, helpText, parseCommandLine, resolveModel, type CommandCtx, type CommandDef } from "../commands/registry";
import { expandTemplate } from "../commands/template";
import type { ModelRef } from "../config/state";
import type { HostClient } from "../host/client";
import { findMentions } from "../mentions/resolve";
import { AUTO_NEEDS_TRUST, type ListedRule } from "../permissions/gate";
import type { DiffStyle } from "./Diff";
import { forgetFiles, mentionText } from "./FilePicker";
import { COMMIT_PROMPT, GITIGNORE_PROMPT, PLAN_REFUSAL, connectCommand, pullCommand, pushCommand, reconnectPlan, userCommands } from "../git/actions";
import type { ConnectionResult, GitPanelInfo, GitRemote } from "../git/info";
import type { ShellFamily } from "../permissions/gate";
import { GitView, type GitAction } from "./GitView";
import { Footer } from "./Footer";
import type { GitInfo } from "./gitStatus";
import { Header, agentRole } from "./Header";
import { highlightVersion, onHighlightFailure, onHighlighted } from "./highlight";
import { Input } from "./Input";
import type { TrustAnswer, TrustCheck } from "../trust/apply";
import { ConfigView, type ConfigAction } from "./ConfigView";
import { defaultKeybinds, keyLabel, wheelLines, type Keybinds } from "./keybinds";
import { useKeys } from "./keys";
import { Muted, wrapLine, type Line } from "./lines";
import type { SessionMeta } from "../sessions/store";
import { UNDO_COMMANDS_NOTE, type UndoAsk, type UndoResult } from "../snapshots/undo";
import { entriesFromMessages } from "./history";
import { ModelPicker, choiceName, type ModelChoice } from "./ModelPicker";
import { SessionPicker } from "./SessionPicker";
import { PermissionPrompt } from "./PermissionPrompt";
import { McpView, type McpManager, type McpUpdater } from "./McpView";
import { McpBrowse, type McpBrowseProps, type McpInstallerLike } from "./McpBrowse";
import { SkillsView, type SkillsBackend } from "./SkillsView";
import { PermissionsView } from "./PermissionsView";
import type { OpenPrompt, PromptBridge } from "./promptBridge";
import { useGlyphs } from "./theme";
import { ThemePicker } from "./ThemePicker";
import { TrustScreen } from "./TrustScreen";
import { StatusLine } from "./StatusLine";
import { Transcript, blockAt, firstRow, transcriptLines, type Entry, type ThinkingMode } from "./Transcript";
import { copyToClipboard } from "./clipboard";
import { clipboardText, copiedBlockNotice, planCopy } from "./copy";
import type { CodeBlock } from "./Markdown";
import { useBlockFocus } from "./useBlockFocus";
import { useShellTimes } from "./useShellTimes";
import { welcomeLines } from "./Welcome";

export type { ModelChoice } from "./ModelPicker";

/** What the screen needs of an AgentSession. */
export interface SessionLike {
  /** `opts.model`: the model for this one turn only. */
  send(text: string, ui: SessionUi, opts?: SendOptions): Promise<void>;
  /** A custom command's `` !`command` ``: the shell tool, asking first; its output or the denial text. */
  runShell?(command: string, opts?: { timeoutMs?: number }): Promise<string>;
  stop(): void;
  setModel(m: ModelRef): void;
  /** The active agent (a session without one is shown as build). */
  readonly agent?: { name: string };
  /** Switches the agent from the next message on; the error text for a name it can't use. */
  setAgent?(name: string): string | undefined;
  dispose(): Promise<void>;
  /** Warnings from loading project instructions (shown when a fresh session starts). */
  readonly instructionWarnings?: string[];
  /** The session's id (its file name); `/sessions` won't delete the open one. */
  readonly id?: string;
  /** The project instruction files in effect (the welcome view lists them). */
  readonly instructionFiles?: string[];
  /** `/export`: writes the session as Markdown into the folder; the notice text. */
  exportMarkdown?(): Promise<string>;
  /** `/compact`: summarises the older turns; the notice text (Esc stops it). */
  compact?(reason: "manual" | "auto"): Promise<string>;
  /** `@file` mentions resolved for a turn on `model` (default: the session's); see resolveMentions. */
  attach?(paths: string[], model?: ModelRef): Promise<{ parts: Part[]; notices: string[]; labels: string[] }>;
  /** `/undo` and `/redo` (Ctrl+Z on an empty box): `ask` shows a hand-edit question as a prompt. */
  undo?(ask: UndoAsk): Promise<UndoResult>;
  redo?(ask: UndoAsk): Promise<UndoResult>;
  /** The conversation (the transcript is rebuilt from it after an undo or redo). */
  readonly messages?: Message[];
}

export interface AppProps {
  folder: string;
  models: ModelChoice[];
  initialModel: ModelRef;
  /** A new session in the folder (at start and on /new); `agent`: the one in use, kept across /new. */
  createSession(model: ModelRef, agent?: string): SessionLike;
  /** Every agent (default: build and plan); Shift+Tab cycles the primary ones. */
  agents?: AgentDef[];
  prompts: PromptBridge;
  /** The model's context window, when known. */
  contextLimit(model: ModelRef): number | undefined;
  onModelChange?(m: ModelRef): void;
  /** /exit or Ctrl+C twice. */
  onExit(): void;
  /** A settings file could not be read, so the starting model is a default: the header says so until another is picked. */
  fallbackModel?: boolean;
  /** Shown once at the start (config warnings). */
  notices?: string[];
  /** Shown when they arrive (MCP servers that failed to start). */
  laterNotices?: Promise<string[]>;
  /** Masks known secrets in text from outside (the highlighter's failure reason). */
  mask?: (text: string) => string;
  /** `/permissions`: the gate's active rules, and removing a saved one. */
  permissions?: { list(): ListedRule[]; remove(rule: ListedRule): Promise<void> };
  /** `/mcp`: the session's MCP servers. */
  mcp?: McpManager;
  /**
   * `/mcp`'s registry browser (`b`) and "Update to" (`u`). `installer` gets the session's shell
   * tool (asking first, like a template's `!command`) for the winget prerequisite installs.
   */
  mcpRegistry?: {
    registry: McpBrowseProps["registry"];
    installer(runShell: (command: string) => Promise<string>): McpInstallerLike;
    updates?: McpUpdater;
  };
  /** `/skills`: installed skills and the public skills index. */
  skills?: SkillsBackend;
  /** `/auto`: the project's auto-approve mode (the gate's), offered only in a trusted folder. */
  autoApprove?: { on(): boolean; trusted(): boolean; set(on: boolean): Promise<void> };
  /** The slash commands: built-ins and custom ones (default: the built-ins). */
  commands?: CommandDef[];
  /**
   * A template's `@path`: the file's text to inline. Default: the session's `attach` (text inlined,
   * images attached to the turn), or left as written when the session can't attach.
   */
  readMention?(p: string): Promise<string>;
  /** The `@` file picker's source: the folder, the host for `fs_glob`, and what read rules hide. */
  files?: { root: string; host: Pick<HostClient, "invoke">; hidden?(abs: string): boolean };
  /** `/git`: the repository panel's rows, the connection check, and whether Git Credential Manager is there. */
  git?: GitControl;
  /** The folder's git branch and state for the header, read at start and after each turn. */
  gitStatus?(): Promise<GitInfo | undefined>;
  /** The welcome view's extras: settings-file providers, and the MCP servers once started. */
  welcome?: { providers: number; mcp?: Promise<string[]> };
  /** `tui.show_thinking`: how thinking blocks start out (default collapsed). */
  showThinking?: ThinkingMode;
  /** `tui.diff_style`: side by side on screens of 140 columns or more when "split". */
  diffStyle?: DiffStyle;
  /** `tui.text_width`: reading width for answers (0: the whole width; default 100). */
  textWidth?: number;
  /** `tui.status_words`: animated working line (default), plain static text (false), or your own words. */
  statusWords?: boolean | string[];
  /** Settings `keybinds` (default: Enter, Ctrl+J, Esc, Tab, …). */
  keybinds?: Keybinds;
  /** `tui.scroll_speed`: lines per mouse-wheel step (1–20, default 3). */
  scrollSpeed?: number;
  /** Mouse reporting is on (`tui.mouse`; default true): code blocks can be clicked to copy and say so. */
  mouse?: boolean;
  /** Puts text on the clipboard (default: clip.exe, see clipboard.ts). */
  clipboard?: (text: string) => Promise<void>;
  /** `tui.timestamps`: `HH:MM` before each user message. */
  timestamps?: boolean;
  /** `/theme`. */
  theme?: ThemeControl;
  /** `/config`. */
  config?: ConfigControl;
  /** `/sessions` and Ctrl+R: the folder's earlier sessions, opening one (its stored model in `currentModel`), deleting one. */
  sessions?: {
    list(): Promise<SessionMeta[]>;
    open(id: string): Promise<SessionLike & { messages: Message[]; currentModel: ModelRef }>;
    remove(id: string): Promise<void>;
  };
  /** The transcript to start with (`-c` / `--session`: the resumed session's). */
  initialEntries?: Entry[];
}

/** What `/git` needs: read-only git in the folder (hardened; see git/info.ts). */
export interface GitControl {
  info(): Promise<GitPanelInfo>;
  check(remote: GitRemote): Promise<ConnectionResult>;
  hasCredentialManager(): Promise<boolean>;
  /** The session's shell, for quoting typed values (default PowerShell). */
  shellFamily?: ShellFamily;
}

/** What `/theme` can do: the themes, the one in effect, a live preview, and keeping one. */
export interface ThemeControl {
  names: string[];
  current(): string;
  /** Draw the screen in this theme; undefined goes back to the theme in effect. */
  preview(name: string | undefined): void;
  /** Keep and save it; resolves to the notices to show. */
  pick(name: string): Promise<string[]>;
}

/** What `/config reload` changed, for the screen. */
export interface ReloadResult {
  /** Warnings from the files. */
  notices: string[];
  /** One line on what was reloaded and what applies when. */
  summary?: string;
  commands?: CommandDef[];
  /** The agents for the next session (`/new`), like the model list. */
  agents?: AgentDef[];
  /** The model list for the next session (`/new`): provider changes apply there. */
  models?: ModelChoice[];
  tui?: { keybinds?: Keybinds; scrollSpeed?: number; mouse?: boolean; timestamps?: boolean; showThinking?: ThinkingMode; diffStyle?: DiffStyle; textWidth?: number; statusWords?: boolean | string[] };
}

/** What `/config` can do. */
export interface ConfigControl {
  /** The settings in effect (renderConfig). */
  lines(): Line[];
  /** `e` / `p`: open (creating when missing) the global or the project file; what happened. */
  open(which: "global" | "project"): Promise<string>;
  /** The trust screen's "Show the file". */
  openFile(file: string): Promise<boolean>;
  /** Rereads the settings; `ask` shows the trust screen when the project's risky parts need it. */
  reload(ask: (check: TrustCheck) => Promise<TrustAnswer>): Promise<ReloadResult>;
}

const CTRL_C_MS = 2000;
/** Said when `/auto on` turns auto-approve on. */
const AUTO_ON_TEXT =
  "Auto-approve is on for this project: edits, shell commands and MCP tools run without asking. Paths outside the folder still ask, and your settings' deny and ask rules still apply. /auto off turns it off.";
/** Header, three rules and the footer, plus one spare row so Ink never treats the frame as overflowing. */
const CHROME_ROWS = 6;
/** The screen row (1-based) of the transcript's first line: the header row, then the rule. */
const TRANSCRIPT_TOP = 3;
/** How long a copy result stays in the footer. */
const COPY_HINT_MS = 4000;
/** A winget install of Node.js or uv may take a while (the shell tool's own maximum). */
const WINGET_TIMEOUT_MS = 600_000;

/** /help with only the built-in commands. */
export const HELP = helpText(builtinCommands());
const BUSY = "A reply is still running: wait for it, or press Esc to stop it.";

let nextId = 0;
const newId = () => `e${++nextId}`;
const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

/** A copy the screen can keep: the runner keeps changing the message it reports. */
const snapshot = (m: Message): Message => ({ ...m, parts: m.parts.map((p) => ({ ...p })), ...(m.meta ? { meta: { ...m.meta } } : {}) });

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
  const { folder, prompts, contextLimit, onExit } = props;
  const { columns, rows } = useScreenSize();
  const width = Math.max(20, columns - 2);
  const g = useGlyphs();
  /** `/config reload`'s screen settings, over the ones from the start. */
  const [tui, setTui] = useState<NonNullable<ReloadResult["tui"]>>({});
  const thinking = tui.showThinking ?? props.showThinking ?? "collapsed";
  const keybinds = useMemo(() => tui.keybinds ?? props.keybinds ?? defaultKeybinds(), [tui.keybinds, props.keybinds]);
  const wheel = wheelLines(tui.scrollSpeed ?? props.scrollSpeed);
  const mouse = tui.mouse ?? props.mouse ?? true;
  const timestamps = tui.timestamps ?? props.timestamps ?? false;
  const [models, setModels] = useState(props.models);
  /** A reload's model list, taken on at the next `/new`. */
  const nextModels = useRef<ModelChoice[] | undefined>(undefined);

  const [model, setModel] = useState(props.initialModel);
  const session = useRef<SessionLike | null>(null);
  if (!session.current) session.current = props.createSession(props.initialModel);
  const [agents, setAgents] = useState(() => props.agents ?? builtinAgents());
  /** The agent in use (the session's, which a resumed session restores). */
  const [agentName, setAgentName] = useState(() => session.current?.agent?.name ?? "build");
  /** Bumped by /new: callbacks from an older session's turn are ignored. */
  const generation = useRef(0);

  const [entries, setEntries] = useState<Entry[]>(() => [
    ...(props.initialEntries ?? []),
    ...(props.notices ?? []).map((text): Entry => ({ kind: "notice", id: newId(), text, tone: "warn" })),
  ]);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<LiveState | undefined>(undefined);
  const [top, setTop] = useState<number | null>(null);
  const blockFocus = useBlockFocus(entries, thinking);
  const shells = useShellTimes();
  const [git, setGit] = useState<GitInfo | undefined>(undefined);
  // Auto-approve lives in the gate (it can change from /auto, /permissions or a reload); read it
  // at each render, and re-render after /auto changes it.
  const [, setAutoSeq] = useState(0);
  const autoOn = props.autoApprove?.on() ?? false;
  const [mcpNames, setMcpNames] = useState<string[]>([]);
  const [prompt, setPrompt] = useState<OpenPrompt | undefined>(() => prompts.current);
  const [picker, setPicker] = useState(false);
  /** `/permissions` open: the rules it lists. */
  const [permsView, setPermsView] = useState<ListedRule[] | undefined>(undefined);
  const [mcpOpen, setMcpOpen] = useState(false);
  /** `/mcp` → `b`: the registry browser (over `/mcp`; kept, hidden, while a permission prompt asks). */
  const [mcpBrowse, setMcpBrowse] = useState(false);
  /** `/skills` open (kept, hidden, while a permission prompt asks). */
  const [skillsOpen, setSkillsOpen] = useState(false);
  /** `/git` open: its rows (undefined while read) and, after `i`, the .gitignore offer. */
  const [gitView, setGitView] = useState<{ info?: GitPanelInfo; offer?: "gitignore" } | undefined>(undefined);
  /** `/sessions` open: the folder's sessions. */
  const [sessionList, setSessionList] = useState<SessionMeta[] | undefined>(undefined);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [inputRows, setInputRows] = useState(1);
  const [overlayRows, setOverlayRows] = useState(1);
  /** The command palette is open (it has Esc and Tab). */
  const [palette, setPalette] = useState(false);
  /** `/theme` open: the theme in effect when it opened. */
  const [themeFrom, setThemeFrom] = useState<string | undefined>(undefined);
  const themeOpen = useRef(false);
  themeOpen.current = themeFrom !== undefined;
  /** `/config` open: the settings it shows. */
  const [configLines, setConfigLines] = useState<Line[] | undefined>(undefined);
  /** A reload asking about the project's risky settings. */
  const [trustAsk, setTrustAsk] = useState<{ check: TrustCheck; answer(a: TrustAnswer): void } | undefined>(undefined);
  const [reloadedCommands, setReloadedCommands] = useState<CommandDef[] | undefined>(undefined);
  const commands = useMemo(() => reloadedCommands ?? props.commands ?? builtinCommands(), [reloadedCommands, props.commands]);
  /** Counts Esc presses: a custom command stopped while its `!`commands run sends nothing. */
  const stops = useRef(0);
  const ctrlC = useRef(0);
  const hintTimer = useRef<NodeJS.Timeout | undefined>(undefined);
  /** An undo or redo running: Esc closes its prompt (as Cancel). */
  const undoing = useRef<AbortController | undefined>(undefined);
  /** An undone turn's message, put into the message box. */
  const [fill, setFill] = useState<{ text: string; seq: number } | undefined>(undefined);

  // A permission prompt takes over from the model picker (so it has the keys and Esc still stops).
  useEffect(
    () =>
      prompts.subscribe((p) => {
        setPrompt(p);
        if (p) {
          setPicker(false);
          setPermsView(undefined);
          setSessionList(undefined);
          setGitView(undefined);
          // The theme picker closes as if Esc was pressed: back to the theme in effect.
          if (themeOpen.current) {
            themeOpen.current = false;
            props.theme?.preview(undefined);
            setThemeFrom(undefined);
          }
        }
      }),
    [prompts],
  );
  useEffect(() => () => clearTimeout(hintTimer.current), []);

  const addNotice = useCallback((text: string, tone: "info" | "warn" | "error" = "info") => {
    setEntries((es) => [...es, { kind: "notice", id: newId(), text, tone }]);
  }, []);

  /** Puts `text` on the clipboard and says so (`notice`), or why not. */
  const copyText = (text: string, notice: string) => {
    const mask = (t: string) => (props.mask ? props.mask(t) : t);
    // Also in the footer, so it is seen when the transcript is scrolled up.
    const say = (t: string, tone: "info" | "error") => {
      addNotice(t, tone);
      setHint(t.replace(/\s+/g, " "));
      clearTimeout(hintTimer.current);
      hintTimer.current = setTimeout(() => setHint(undefined), COPY_HINT_MS);
    };
    (props.clipboard ?? copyToClipboard)(clipboardText(text)).then(
      () => say(mask(notice), "info"),
      (e: unknown) => say(mask(e instanceof Error ? e.message : String(e)), "error"),
    );
  };

  const refreshGit = useCallback(() => {
    props.gitStatus?.().then(setGit, () => setGit(undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // If code highlighting can't start, every code block and diff is plain: say so once.
  useEffect(() => {
    onHighlightFailure((reason) => addNotice(`Code highlighting isn't available: ${props.mask ? props.mask(reason) : reason}`, "warn"));
    return () => onHighlightFailure(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addNotice]);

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

  const trackShell = shells.track;
  const upsert = useCallback(
    (m: Message) => {
      trackShell(m);
      const e: Entry = { kind: "assistant", id: m.id, msg: snapshot(m) };
      setEntries((es) => {
        const i = es.findIndex((x) => x.kind === "assistant" && x.id === m.id);
        if (i < 0) return [...es, e];
        const next = es.slice();
        next[i] = e;
        return next;
      });
    },
    [trackShell],
  );

  /** A turn is over: the screen is idle again, a stopped turn says so, and the header's git rereads. */
  const endTurn = (stopped: boolean) => {
    setBusy(false);
    setLive(undefined);
    if (stopped) setEntries((es) => [...es, { kind: "stopped", id: newId() }]);
    shells.closeAll();
    refreshGit();
  };

  /** Shows `shown` as the user's line and marks the screen busy; returns the line's id. */
  const startUserTurn = (shown: string): string => {
    const id = newId();
    setEntries((es) => [...es, { kind: "user", id, text: shown, ...(timestamps ? { at: Date.now() } : {}) }]);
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
    // Provider changes from /config reload apply here; a model that went away gives way to the first.
    let next = model;
    let moved: string | undefined;
    const list = nextModels.current;
    nextModels.current = undefined;
    if (list) {
      setModels(list);
      if (list.length && !list.some((m) => same(m.ref, model))) {
        next = list[0].ref;
        moved = `The model ${model.modelId} is no longer set up; using ${choiceName(list[0])}.`;
        setModel(next);
        props.onModelChange?.(next);
      }
    }
    // The agent in use carries over; a reload that removed it leaves the session on build, with its notice.
    session.current = props.createSession(next, agentName);
    setAgentName(session.current.agent?.name ?? agentName);
    // The file picker lists the folder afresh in a new session.
    if (props.files) forgetFiles(props.files.host);
    setEntries([
      ...(session.current.instructionWarnings ?? []).map((text): Entry => ({ kind: "notice", id: newId(), text, tone: "warn" })),
      ...(moved ? [{ kind: "notice", id: newId(), text: moved, tone: "warn" } as Entry] : []),
    ]);
    setBusy(false);
    setLive(undefined);
    setTop(null);
    blockFocus.reset();
    shells.reset();
  };

  const openSessions = () => {
    const api = props.sessions;
    if (!api) return addNotice("Earlier sessions aren't available here.", "warn");
    api.list().then(setSessionList, (e: unknown) => addNotice(`Couldn't list the sessions: ${e instanceof Error ? e.message : String(e)}`, "error"));
  };

  /** Carries on session `id`: its transcript on screen, the old session closed like /new does. */
  const resumeSession = async (id: string) => {
    const api = props.sessions;
    const meta = sessionList?.find((s) => s.id === id);
    setSessionList(undefined);
    if (!api) return;
    // A second AgentSession on the same file would write over this one's.
    if (session.current?.id !== undefined && id === session.current.id) return addNotice("That session is already open.");
    if (busy) return addNotice(BUSY, "warn");
    let next: Awaited<ReturnType<typeof api.open>>;
    try {
      next = await api.open(id);
    } catch (e) {
      return addNotice(`Couldn't open that session: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
    const old = session.current;
    generation.current++;
    void old?.dispose().catch(() => {});
    session.current = next;
    // The agent it was left in.
    setAgentName(next.agent?.name ?? "build");
    // Its model when still set up; otherwise the one in use now, with a notice.
    const theirs = next.currentModel;
    let moved: string | undefined;
    if (models.some((m) => same(m.ref, theirs))) {
      if (!same(theirs, model)) {
        setModel(theirs);
        props.onModelChange?.(theirs);
      }
    } else {
      const c = models.find((m) => same(m.ref, model));
      next.setModel(model);
      moved = `The model ${theirs.modelId} from that session isn't available; using ${c ? choiceName(c) : model.modelId}.`;
    }
    if (props.files) forgetFiles(props.files.host);
    const note = (text: string, tone: "info" | "warn" = "warn"): Entry => ({ kind: "notice", id: newId(), text, tone });
    setEntries([
      ...entriesFromMessages(next.messages),
      ...(next.instructionWarnings ?? []).map((t) => note(t)),
      ...(moved ? [note(moved)] : []),
      note(`Resumed${meta ? ` "${meta.title}"` : ""} (${next.messages.length} messages).`, "info"),
    ]);
    setBusy(false);
    setLive(undefined);
    setTop(null);
    blockFocus.reset();
    shells.reset();
  };

  /** A template's `` !`command` ``: run through the session's shell tool, shown as a tool line. */
  const shellForTemplate = async (command: string, mine: () => boolean, display: (s: string) => string = (t) => t, timeoutMs?: number): Promise<string> => {
    const id = newId();
    const call = { type: "tool_call" as const, id, name: "shell", args: { command } };
    const show = (part: Message["parts"][number]) =>
      mine() && upsert({ id, conversationId: "", role: "assistant", createdAt: Date.now(), parts: [part] });
    show({ ...call, status: "running" });
    const s = session.current!;
    let result: string;
    try {
      result = s.runShell ? await (timeoutMs !== undefined ? s.runShell(command, { timeoutMs }) : s.runShell(command)) : "Error: shell commands can't run here.";
    } catch (e) {
      result = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    show({ ...call, status: result.startsWith("Error:") ? "error" : "done", result: display(result) });
    return result;
  };
  const shellRef = useRef(shellForTemplate);
  shellRef.current = shellForTemplate;
  /** One installer per screen (it keeps a PATH re-read after a winget install). */
  const mcpInstaller = useMemo(
    () => props.mcpRegistry?.installer((command) => shellRef.current(command, () => true, (t) => t, WINGET_TIMEOUT_MS)),
    [props.mcpRegistry],
  );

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
    // The command's agent runs this turn only; the screen's agent stays as it is.
    const opts: SendOptions = { ...(model ? { model } : {}), ...(c.agent ? { agent: c.agent } : {}), ...(images.length ? { attachments: images } : {}) };
    turn(text, gen, Object.keys(opts).length ? opts : undefined, stopped);
  };

  /**
   * `/undo` / `/redo`: the session puts the files back (asking here about hand edits), then the
   * transcript is rebuilt from its messages and what happened is told as notices.
   */
  const undoRedo = async (which: "undo" | "redo") => {
    const s = session.current!;
    const run = which === "undo" ? s.undo : s.redo;
    if (!run) return addNotice("Undo isn't available here.", "warn");
    if (busy || undoing.current) return addNotice(BUSY, "warn");
    const gen = generation.current;
    const abort = new AbortController();
    undoing.current = abort;
    let r: UndoResult;
    try {
      // A prompt closed by Esc answers "deny", which undo takes as Cancel.
      r = await run.call(s, (req) => prompts.ask(req, abort.signal));
    } catch (e) {
      if (gen === generation.current) addNotice(`/${which} failed: ${e instanceof Error ? e.message : String(e)}`, "error");
      return;
    } finally {
      if (undoing.current === abort) undoing.current = undefined;
    }
    if (gen !== generation.current) return;
    if (r.kind !== "done") {
      if (r.kind === "off") addNotice('Undo is off ("snapshots": false in the settings).', "warn");
      else if (r.kind === "nothing") addNotice(which === "undo" ? "Nothing to undo." : "Nothing to redo.");
      else addNotice(which === "undo" ? "Undo cancelled; nothing was changed." : "Redo cancelled; nothing was changed.");
      return;
    }
    const note = (text: string, tone: "info" | "warn" = "info"): Entry => ({ kind: "notice", id: newId(), text, tone });
    const verb = which === "undo" ? "Undid" : "Redid";
    setEntries([
      ...entriesFromMessages(s.messages ?? []),
      note(r.restored.length ? `${verb}: ${r.restored.join(", ")}.` : `${verb} the turn; no files needed putting back.`),
      ...(r.skipped.length ? [note(`Skipped (changed by hand): ${r.skipped.join(", ")}.`, "warn")] : []),
      ...(r.failed ?? []).map((f) => note(`Couldn't restore ${f.path}: ${f.reason}.`, "warn")),
      ...(r.commands.length ? [note(`${UNDO_COMMANDS_NOTE}: ${r.commands.join("; ")}`, "warn")] : []),
      ...(r.saveError ? [note(`Couldn't save the session: ${r.saveError}`, "warn")] : []),
    ]);
    setTop(null);
    blockFocus.reset();
    shells.reset();
    if (r.userText) {
      const text = r.userText;
      setFill((f) => ({ text, seq: (f?.seq ?? 0) + 1 }));
    }
  };

  /** Switches the agent: from the next message on (a running reply keeps the one it started with). */
  const switchAgent = (name: string) => {
    const s = session.current!;
    if (!s.setAgent) return addNotice("Agents can't be switched here.", "warn");
    const err = s.setAgent(name);
    if (err) return addNotice(err, "warn");
    const now = s.agent?.name ?? name.trim().toLowerCase();
    setAgentName(now);
    if (busy) addNotice(`Switches to ${now} from the next message.`);
  };

  const primaries = primaryAgents(agents);
  /** Shift+Tab: the next primary agent, build and plan first, wrapping round. */
  const nextAgentName = primaries.length ? primaries[(primaries.findIndex((a) => a.name === agentName) + 1) % primaries.length].name : "build";

  // ---- /git ----
  /** Bumped each time the panel opens: a slow read for an older one is dropped. */
  const gitSeq = useRef(0);
  const openGit = (offer?: "gitignore") => {
    const api = props.git;
    if (!api) return addNotice("The git panel isn't available here.", "warn");
    const seq = ++gitSeq.current;
    setGitView({ ...(offer ? { offer } : {}) });
    api.info().then(
      (info) => seq === gitSeq.current && setGitView((v) => (v ? { ...v, info } : v)),
      (e: unknown) => {
        if (seq !== gitSeq.current) return;
        setGitView(undefined);
        addNotice(`Couldn't read the repository: ${e instanceof Error ? e.message : String(e)}`, "error");
      },
    );
  };

  /** Runs `commands` one after another through the session's shell tool (each asked about), shown as tool lines; stops at the first that fails. True when all succeeded. */
  const gitShell = async (commands: string[]): Promise<boolean> => {
    const gen = generation.current;
    const stopped = stops.current;
    const mine = () => gen === generation.current;
    setBusy(true);
    let ok = true;
    try {
      for (const c of commands) {
        if (stopped !== stops.current) {
          ok = false;
          break;
        }
        const r = await shellForTemplate(c, mine, (t) => (props.mask ? props.mask(t) : t));
        if (!/^Exit code: 0\b/.test(r)) {
          ok = false;
          break;
        }
      }
    } finally {
      if (mine()) {
        setBusy(false);
        refreshGit();
      }
    }
    return ok && stopped === stops.current && mine();
  };

  const gitAction = async (a: GitAction) => {
    const info = gitView?.info;
    gitSeq.current++;
    setGitView(undefined);
    if (agentName === "plan" && a.kind !== "check") return addNotice(PLAN_REFUSAL, "warn");
    if (busy && a.kind !== "check") return addNotice(BUSY, "warn");
    const failed = (e: unknown) => addNotice(`/git: ${e instanceof Error ? e.message : String(e)}`, "error");
    const family = props.git?.shellFamily ?? "powershell";
    // Push, pull and sign-in: never where the repository could make the shell's git run programs.
    if ((a.kind === "push" || a.kind === "pull" || a.kind === "reconnect") && info?.kind === "repo" && info.shellRisk) {
      return addNotice(`Push, pull and sign-in are off here: ${info.shellRisk}. Use your own git tool.`, "warn");
    }
    switch (a.kind) {
      case "commit":
        return send(COMMIT_PROMPT, "/git commit");
      case "gitignore":
        return send(GITIGNORE_PROMPT, "/git .gitignore");
      case "push":
      case "pull": {
        if (!info) return;
        const r = a.kind === "push" ? pushCommand(info, family) : pullCommand(info);
        if ("error" in r) return addNotice(r.error, "warn");
        await gitShell([r.command]);
        return;
      }
      case "connect": {
        if (!info) return;
        const r = connectCommand(info, a.url, family);
        if ("error" in r) return addNotice(r.error, "warn");
        addNotice(r.replaces ? "origin exists: changing its URL (git remote set-url)." : "Adding the remote origin (git remote add).");
        await gitShell([r.command]);
        return;
      }
      case "init":
        if (await gitShell(["git init"])) openGit("gitignore");
        return;
      case "user": {
        const u = userCommands(a.name, a.email, a.global, family);
        if ("error" in u) return addNotice(u.error, "warn");
        await gitShell(u.commands);
        return;
      }
      case "check": {
        const api = props.git;
        if (!api) return;
        addNotice(`Checking the connection to ${a.remote.name}…`);
        try {
          const r = await api.check(a.remote);
          addNotice(r.text, r.kind === "connected" ? "info" : "warn");
        } catch (e) {
          failed(e);
        }
        return;
      }
      case "reconnect": {
        const api = props.git;
        if (!api) return;
        let gcm = false;
        try {
          gcm = await api.hasCredentialManager();
        } catch {
          gcm = false;
        }
        const plan = reconnectPlan(a.remote, gcm);
        if (plan.kind === "explain") return addNotice(plan.text, "warn");
        addNotice(
          plan.via === "github"
            ? "Signing in to GitHub with Git Credential Manager: it opens its own sign-in window. Press k afterwards in /git to check."
            : `Fetching from ${a.remote.name} so Git Credential Manager can ask you to sign in (nothing is changed). Press k afterwards in /git to check.`,
        );
        await gitShell([plan.command]);
        return;
      }
    }
  };

  const commandCtx: CommandCtx = {
    openGit: () => openGit(),
    openMcp: () => {
      if (props.mcp) setMcpOpen(true);
      else addNotice("MCP servers aren't available here.", "warn");
    },
    openSkills: () => {
      if (props.skills) setSkillsOpen(true);
      else addNotice("Skills aren't available here.", "warn");
    },
    copy: (arg) => {
      // The latest turn: every assistant message after the last thing the user said.
      let from = entries.length - 1;
      while (from >= 0 && entries[from].kind !== "user") from--;
      const replies: string[] = [];
      for (const e of entries.slice(from + 1)) {
        if (e.kind !== "assistant") continue;
        const text = e.msg.parts.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text] : [])).join("\n\n");
        if (text) replies.push(text);
      }
      const plan = planCopy(arg, replies);
      if (plan.ok) copyText(plan.text, plan.notice);
      else addNotice(plan.notice, plan.tone);
    },
    switchAgent,
    listAgents: () => addNotice(`Agents: ${primaries.map((a) => a.name).join(", ")}. In use: ${agentName}.`),
    notice: addNotice,
    openModelPicker: () => setPicker(true),
    newSession: () => freshSession(),
    exit: () => onExit(),
    showPermissions: () => {
      if (props.permissions) setPermsView(props.permissions.list());
      else addNotice("Permission rules aren't available here.", "warn");
    },
    autoApprove: (mode) => {
      const ctl = props.autoApprove;
      if (!ctl) return addNotice("Auto-approve isn't available here.", "warn");
      if (mode === "off") {
        void ctl.set(false).then(
          () => {
            setAutoSeq((n) => n + 1);
            addNotice("Auto-approve is off: actions ask as usual.");
          },
          (e: unknown) => addNotice(`Couldn't turn auto-approve off: ${e instanceof Error ? e.message : String(e)}`, "error"),
        );
        return;
      }
      if (!ctl.trusted()) return addNotice(AUTO_NEEDS_TRUST, "warn");
      if (mode === "show") return addNotice(ctl.on() ? `Auto-approve is on for this project. /auto off turns it off.` : `Auto-approve is off for this project. /auto on turns it on.`);
      void ctl.set(true).then(
        () => {
          setAutoSeq((n) => n + 1);
          addNotice(AUTO_ON_TEXT, "warn");
        },
        (e: unknown) => {
          // On for this run even when it couldn't be saved.
          setAutoSeq((n) => n + 1);
          addNotice(`Auto-approve is on for this run; couldn't save it: ${e instanceof Error ? e.message : String(e)}`, "warn");
        },
      );
    },
    openSessionPicker: openSessions,
    openThemePicker: () => {
      if (props.theme) setThemeFrom(props.theme.current());
      else addNotice("Themes can't be changed here.", "warn");
    },
    showConfig: (reload) => {
      const cfg = props.config;
      if (!cfg) return addNotice("The settings aren't available here.", "warn");
      if (reload) void reloadSettings().catch((e: unknown) => addNotice(`Couldn't reload the settings: ${e instanceof Error ? e.message : String(e)}`, "error"));
      else setConfigLines(cfg.lines());
    },
    sendPrompt: (text, shown) => send(text, shown),
    undo: () => void undoRedo("undo"),
    redo: () => void undoRedo("redo"),
    exportSession: async () => (await session.current!.exportMarkdown?.()) ?? "Export isn't available here.",
    compact: async () => (await session.current!.compact?.("manual")) ?? "Compaction isn't available here.",
    commands,
    keys: {
      submit: keyLabel(keybinds.submit.spec),
      newline: keyLabel(keybinds.newline.spec),
      stop: keyLabel(keybinds.stop.spec),
      details: keyLabel(keybinds.details.spec),
      sessions: keyLabel(keybinds.sessions.spec),
      undo: keyLabel(keybinds.undo.spec),
      agent_cycle: keyLabel(keybinds.agent_cycle.spec),
    },
  };

  /** The trust screen over the screen, for a reload; Ctrl+C there means safe settings, never trust. */
  const askTrust = (check: TrustCheck) =>
    new Promise<TrustAnswer>((resolve) =>
      setTrustAsk({
        check,
        answer: (a) => {
          setTrustAsk(undefined);
          resolve(a === "cancel" ? "safe" : a);
        },
      }),
    );

  /** `/config reload` (or `r` in /config): reread, then take on what applies now. */
  const reloadSettings = async (): Promise<ReloadResult> => {
    const r = await props.config!.reload(askTrust);
    r.notices.forEach((n) => addNotice(n, "warn"));
    if (r.summary) addNotice(r.summary);
    if (r.commands) setReloadedCommands(r.commands);
    // The open session took the reloaded agents on already (its agent may have fallen back to build).
    if (r.agents) {
      setAgents(r.agents);
      setAgentName(session.current?.agent?.name ?? "build");
    }
    if (r.models) nextModels.current = r.models;
    if (r.tui) setTui(r.tui);
    return r;
  };

  const configAction = async (a: ConfigAction): Promise<string | undefined> => {
    const cfg = props.config;
    if (!cfg) return undefined;
    if (a !== "reload") return cfg.open(a);
    const r = await reloadSettings();
    setConfigLines(cfg.lines());
    const what = r.summary ?? "Reloaded.";
    return r.notices.length ? `${what} ${r.notices.length} notice(s) in the conversation.` : what;
  };

  const keepTheme = (name: string) => {
    setThemeFrom(undefined);
    const t = props.theme;
    if (!t) return;
    void t.pick(name).then(
      (ns) => ns.forEach((n) => addNotice(n)),
      (e: unknown) => addNotice(`Couldn't save the theme: ${e instanceof Error ? e.message : String(e)}`, "error"),
    );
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
  const overlay = picker || sessionList !== undefined || permsView !== undefined || gitView !== undefined || mcpOpen || mcpBrowse || skillsOpen || themeFrom !== undefined || configLines !== undefined || trustAsk !== undefined;
  const bottomRows = prompt || overlay ? overlayRows : inputRows;
  // The working line has its own row under the transcript (own ticker); not while a prompt or overlay is open.
  const showStatus = busy && !prompt && !overlay;
  const viewH = Math.max(1, rows - CHROME_ROWS - bottomRows - (showStatus ? 1 : 0));
  const turnStart = useRef(0);
  if (busy && !turnStart.current) turnStart.current = Date.now();
  if (!busy) turnStart.current = 0;
  const choice = models.find((m) => same(m.ref, model));
  const modelLabel = choice?.label ?? model.modelId;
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
  const providers = props.welcome?.providers ?? 0;
  const welcome = useMemo(() => {
    if (!fresh) return [];
    const extras = { instructions: instructionFiles ?? [], mcp: mcpNames, providers };
    return welcomeLines({ width, model: modelLabel, folder, extras, agentKey: keyLabel(keybinds.agent_cycle.spec) }, g).flatMap((l) => wrapLine(l, width));
  }, [fresh, width, modelLabel, folder, instructionFiles, mcpNames, providers, g, keybinds]);
  const { focus, flipped } = blockFocus;
  const { tick, elapsed } = shells;
  // A code block's highlighting arrives after it is first drawn (plain): draw again then.
  const highlighted = useSyncExternalStore(onHighlighted, highlightVersion);
  const diffStyle = tui.diffStyle ?? props.diffStyle;
  const textWidth = tui.textWidth ?? props.textWidth;
  const statusWords = tui.statusWords ?? props.statusWords ?? true;
  const copyHint = mouse ? "click to copy" : "/copy";
  const { lines, focusRow, codes } = useMemo(() => {
    const view = { thinking, flipped, copyHint, ...(focus ? { focus } : {}), elapsed: elapsed(), frame: tick, ...(diffStyle ? { diffStyle } : {}), ...(textWidth !== undefined ? { textWidth } : {}) };
    const t = transcriptLines(entries, width, view, g);
    return { lines: [...welcome, ...t.lines], focusRow: t.focusRow < 0 ? -1 : welcome.length + t.focusRow, codes: new Map<string, CodeBlock>(t.codes.map((c) => [c.id, c])) };
    // `highlighted` is read by transcriptLines through highlightVersion().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [welcome, entries, width, thinking, flipped, focus, elapsed, tick, g, diffStyle, textWidth, highlighted, copyHint]);
  const total = useRef(0);
  total.current = lines.length;

  // Keep the focused block in view.
  useEffect(() => {
    if (focusRow < 0) return;
    const first = firstRow(lines.length, viewH, top);
    const bottom = Math.max(0, lines.length - viewH);
    if (focusRow < first) setTop(focusRow);
    else if (focusRow >= first + viewH) setTop(focusRow - viewH + 1 >= bottom ? null : focusRow - viewH + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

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
    // The command palette and the file picker have Esc and Tab while open (and Up/Down: the input
    // passes those to the transcript's focus only when it is empty and has nothing open).
    if (palette && !prompt && (k.kind === "escape" || k.kind === "tab")) return;
    if (keybinds.stop.matches(k)) {
      stops.current++;
      session.current!.stop();
      undoing.current?.abort();
    }
    // While a permission prompt is open, PgUp/PgDn scroll its detail instead.
    else if (k.kind === "pageup" && !prompt) scroll(-(viewH - 1));
    else if (k.kind === "pagedown" && !prompt) scroll(viewH - 1);
    else if (k.kind === "wheelup") scroll(-wheel);
    else if (k.kind === "wheeldown") scroll(wheel);
    else if (k.kind === "click" && !prompt) {
      // The transcript is inside one column of padding each side.
      const id = blockAt(lines, { height: viewH, top, width, rowOffset: TRANSCRIPT_TOP, inset: 1 }, k.x, k.y);
      const block = id !== undefined ? codes.get(id) : undefined;
      if (block) copyText(block.code, copiedBlockNotice(block));
    }
    else if (keybinds.details.matches(k) && !prompt) blockFocus.toggle();
    else if (keybinds.sessions.matches(k) && !prompt) openSessions();
    else if (keybinds.agent_cycle.matches(k) && !prompt) switchAgent(nextAgentName);
  });

  const used = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind === "assistant" && e.msg.meta?.tokensIn) return e.msg.meta.tokensIn + (e.msg.meta.tokensOut ?? 0);
    }
    return undefined;
  }, [entries]);

  const rule =<Muted role="border">{g.rule.repeat(columns)}</Muted>;
  // The rules around the message box show the agent in use.
  const inputRule = <Muted role={agentRole(agentName)}>{g.rule.repeat(columns)}</Muted>;
  const scrolled = top !== null && firstRow(lines.length, viewH, top) < Math.max(0, lines.length - viewH);

  return (
    <Box flexDirection="column" width={columns}>
      <Box paddingX={1} width={columns}>
        <Header
          width={width}
          folder={folder}
          model={modelLabel}
          agent={agentName}
          auto={autoOn}
          fallback={props.fallbackModel === true && same(model, props.initialModel)}
          {...(git ? { git } : {})}
        />
      </Box>
      {rule}
      <Box paddingX={1}>
        <Transcript lines={lines} height={viewH} top={top} width={width} />
      </Box>
      {showStatus && (
        <Box paddingX={1}>
          <StatusLine live={live} stopKey={keyLabel(keybinds.stop.spec)} words={statusWords} startedAt={turnStart.current} width={width} />
        </Box>
      )}
      {inputRule}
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
        {sessionList && !prompt && !picker && (
          <SessionPicker
            sessions={sessionList}
            currentId={session.current?.id}
            providerName={(id) => models.find((m) => m.ref.providerId === id)?.provider ?? id}
            width={width}
            maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 4))}
            onPick={(id) => void resumeSession(id)}
            onRemove={(id) => {
              const api = props.sessions;
              if (!api) return;
              void api.remove(id).then(
                () => setSessionList((l) => l?.filter((s) => s.id !== id)),
                (e: unknown) => addNotice(`Couldn't delete the session: ${e instanceof Error ? e.message : String(e)}`, "error"),
              );
            }}
            onCancel={() => setSessionList(undefined)}
            onRows={setOverlayRows}
          />
        )}
        {permsView && !prompt && !picker && !sessionList && (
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
        {mcpOpen && mcpBrowse && props.mcpRegistry && mcpInstaller && (
          <Box display={prompt ? "none" : "flex"}>
            <McpBrowse
              registry={props.mcpRegistry.registry}
              installer={mcpInstaller}
              active={!prompt}
              replyRunning={busy}
              width={width}
              maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 8))}
              onNotice={(t) => addNotice(t)}
              onClose={() => setMcpBrowse(false)}
              {...(prompt ? {} : { onRows: setOverlayRows })}
            />
          </Box>
        )}
        {mcpOpen && !mcpBrowse && props.mcp && !prompt && !picker && !sessionList && !permsView && !gitView && (
          <McpView
            control={props.mcp}
            {...(props.mcpRegistry && mcpInstaller ? { browse: () => setMcpBrowse(true) } : {})}
            {...(props.mcpRegistry?.updates ? { updates: props.mcpRegistry.updates } : {})}
            width={width}
            maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 4))}
            onNotice={(t) => addNotice(t)}
            onClose={() => {
              setMcpOpen(false);
              setMcpBrowse(false);
            }}
            onRows={setOverlayRows}
          />
        )}
        {skillsOpen && props.skills && !mcpOpen && !picker && !sessionList && !permsView && !gitView && (
          <Box display={prompt ? "none" : "flex"}>
            <SkillsView
              backend={props.skills}
              active={!prompt}
              width={width}
              maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 8))}
              onNotice={(t, tone) => addNotice(t, tone)}
              onClose={() => setSkillsOpen(false)}
              {...(prompt ? {} : { onRows: setOverlayRows })}
            />
          </Box>
        )}
        {gitView && !mcpOpen && !prompt && !picker && !sessionList && !permsView && (
          <GitView
            info={gitView.info}
            {...(gitView.offer ? { offer: gitView.offer } : {})}
            plan={agentName === "plan"}
            shellFamily={props.git?.shellFamily ?? "powershell"}
            busy={busy}
            width={width}
            onAction={(a) => void gitAction(a)}
            onClose={() => {
              gitSeq.current++;
              setGitView(undefined);
            }}
            onRows={setOverlayRows}
          />
        )}
        {themeFrom !== undefined && props.theme && !prompt && (
          <ThemePicker
            themes={props.theme.names}
            current={themeFrom}
            width={width}
            maxRows={Math.max(3, Math.min(12, rows - CHROME_ROWS - 4))}
            onPreview={(n) => props.theme?.preview(n)}
            onPick={keepTheme}
            onCancel={() => {
              setThemeFrom(undefined);
              props.theme?.preview(undefined);
            }}
            onRows={setOverlayRows}
          />
        )}
        {configLines && !prompt && (
          <Box display={trustAsk ? "none" : "flex"}>
            <ConfigView
              lines={configLines}
              width={width}
              active={!trustAsk}
              maxRows={Math.max(3, Math.min(20, rows - CHROME_ROWS - 6))}
              onAction={configAction}
              onClose={() => setConfigLines(undefined)}
              onRows={trustAsk ? undefined : setOverlayRows}
            />
          </Box>
        )}
        {trustAsk && !prompt && (
          <TrustScreen
            parts={trustAsk.check.parts}
            changed={trustAsk.check.status === "changed" ? trustAsk.check.changed : undefined}
            file={trustAsk.check.file}
            width={width}
            onChoice={(c) => {
              if (c === "show") return props.config ? props.config.openFile(trustAsk.check.file) : false;
              trustAsk.answer(c);
            }}
            onCancel={() => trustAsk.answer("cancel")}
            onRows={setOverlayRows}
            maxRows={Math.max(12, rows - CHROME_ROWS)}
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
            onEmptyArrow={blockFocus.move}
            onEmptyUndo={() => void undoRedo("undo")}
            {...(fill ? { fill } : {})}
            keybinds={keybinds}
            {...(props.files ? { files: props.files } : {})}
            maxRows={Math.max(1, Math.min(10, rows - CHROME_ROWS - 4))}
            placeholder="Ask anything, or type /help"
          />
        </Box>
      </Box>
      {inputRule}
      <Box paddingX={1}>
        <Footer width={width} used={used} stopKey={keyLabel(keybinds.stop.spec)} nextAgent={nextAgentName} cycleKey={keyLabel(keybinds.agent_cycle.spec)} auto={autoOn} limit={contextLimit(model)} hint={hint ?? (scrolled ? "Scrolled up · PgDn to follow" : undefined)} />
      </Box>
    </Box>
  );
}
