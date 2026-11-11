// Keybinds (settings `keybinds`) and the screen settings read with them (`tui.mouse`,
// `tui.scroll_speed`).
//
// A key is written `enter`, `escape`, `tab`, `shift+tab`, `ctrl+<letter>`, `alt+enter`, `pageup`,
// `pagedown`, `up` or `down`. Phase 1 uses submit, newline, stop and details; sessions, undo and
// agent_cycle are checked and kept for later phases. A key that can't be read, Ctrl+C (always stop
// and quit), a message-box editing key, or a key another action already has keeps the default,
// with one warning. Matchers only ever match keys, never typed or pasted text, so a pasted line
// break can't submit whatever submit is bound to (Input also waits on a submit key that arrives
// with or right after a chunk of text, as round 1 did for Enter).

import type { ZSettings } from "../settings/schema";
import type { Key } from "./keys";

export const ACTIONS = ["submit", "newline", "stop", "details", "sessions", "undo", "agent_cycle"] as const;
export type Action = (typeof ACTIONS)[number];

/** Actions later phases add (sessions, undo, agent cycling): until then their default keys are free to use. */
const NOT_YET: ReadonlySet<Action> = new Set<Action>(["sessions", "undo", "agent_cycle"]);

export const DEFAULT_KEYBINDS: Record<Action, string> = {
  submit: "enter",
  newline: "ctrl+j",
  stop: "escape",
  details: "tab",
  sessions: "ctrl+r",
  undo: "ctrl+z",
  agent_cycle: "shift+tab",
};

export interface KeyMatcher {
  /** The key as written, normalised (`ctrl+s`). */
  spec: string;
  matches(k: Key): boolean;
}

export type Keybinds = Record<Action, KeyMatcher>;

/** Ctrl+letters that are the same byte as a named key. */
const CTRL_SAME: Record<string, string> = { i: "tab", m: "enter" };
/** Ctrl+letters the message box uses for editing (Ctrl+H is Backspace). */
const CTRL_EDITING = new Set(["a", "e", "h", "u"]);

const NAMED: Record<string, (k: Key) => boolean> = {
  enter: (k) => k.kind === "enter",
  escape: (k) => k.kind === "escape",
  tab: (k) => k.kind === "tab",
  "shift+tab": (k) => k.kind === "backtab",
  "alt+enter": (k) => k.kind === "newline" && !!k.alt,
  "ctrl+j": (k) => k.kind === "newline" && !k.alt,
  pageup: (k) => k.kind === "pageup",
  pagedown: (k) => k.kind === "pagedown",
  up: (k) => k.kind === "up",
  down: (k) => k.kind === "down",
};

const normalise = (spec: string) => spec.trim().toLowerCase().replace(/\s*\+\s*/g, "+").replace(/^esc$/, "escape").replace(/^return$/, "enter");

/** A key spec → its matcher; undefined when it isn't one of the keys above (or is Ctrl+C). */
export function parseKey(spec: string): KeyMatcher | undefined {
  let s = normalise(spec);
  const ctrl = /^ctrl\+([a-z])$/.exec(s);
  if (ctrl) {
    const letter = ctrl[1];
    if (letter === "c") return undefined;
    if (CTRL_SAME[letter]) s = CTRL_SAME[letter];
    // (Ctrl+A/E/H/U arrive as editing keys, never as "ctrl": resolveKeybinds refuses them.)
    else if (letter !== "j") return { spec: s, matches: (k) => k.kind === "ctrl" && k.letter === letter };
  }
  const named = NAMED[s];
  return named ? { spec: s, matches: named } : undefined;
}

/** Actions typed or pressed in the message box, which can't take a cursor or scroll key. */
const TEXT_ACTIONS: ReadonlySet<Action> = new Set(["submit", "newline", "details"]);
const MOVE_KEYS = new Set(["up", "down", "pageup", "pagedown"]);

const isCtrlC = (spec: string) => normalise(spec) === "ctrl+c";
const isEditing = (spec: string) => {
  const m = /^ctrl\+([a-z])$/.exec(normalise(spec));
  return !!m && CTRL_EDITING.has(m[1]);
};

/** The settings' keybinds over the defaults; each refused key is one `warn` and keeps its default. */
export function resolveKeybinds(user: ZSettings["keybinds"], warn: (w: string) => void = () => {}): Keybinds {
  const out = {} as Keybinds;
  const fromUser = new Set<Action>();
  const refused = new Map<Action, string>();
  const keep = (a: Action, why: string) => refused.set(a, `keybinds.${a}: ${why}; keeping "${DEFAULT_KEYBINDS[a]}".`);
  for (const a of ACTIONS) {
    const want = user?.[a];
    out[a] = parseKey(DEFAULT_KEYBINDS[a])!;
    if (want === undefined) continue;
    if (isCtrlC(want)) keep(a, "Ctrl+C can't be rebound (it always stops and quits)");
    else if (isEditing(want)) keep(a, `"${want}" is an editing key in the message box`);
    else if (TEXT_ACTIONS.has(a) && MOVE_KEYS.has(normalise(want))) keep(a, `"${normalise(want)}" moves the cursor or scrolls`);
    else {
      const m = parseKey(want);
      if (!m) keep(a, `"${want}" is not a key ZeeChat knows`);
      else {
        out[a] = m;
        fromUser.add(a);
      }
    }
  }
  // A user's key that another action already has (its default or another user key) is refused.
  // Restoring a default can clash with a key accepted earlier, so this runs until nothing clashes;
  // it ends, since each round takes back at least one user key, and the defaults never clash.
  // Later actions are checked first, so of two user keys that clash the earlier action's is kept.
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of [...ACTIONS].reverse()) {
      if (!fromUser.has(a)) continue;
      // An action not built yet (NOT_YET) only holds its key when the user set it: its default is free.
      const other = ACTIONS.find((b) => b !== a && (fromUser.has(b) || !NOT_YET.has(b)) && out[b].spec === out[a].spec);
      if (!other) continue;
      keep(a, `"${out[a].spec}" is already used by ${other}`);
      out[a] = parseKey(DEFAULT_KEYBINDS[a])!;
      fromUser.delete(a);
      changed = true;
    }
  }
  for (const a of ACTIONS) if (refused.has(a)) warn(refused.get(a)!);
  return out;
}

const LABELS: Record<string, string> = { enter: "Enter", escape: "Esc", tab: "Tab", pageup: "PgUp", pagedown: "PgDn", up: "Up", down: "Down", shift: "Shift", alt: "Alt", ctrl: "Ctrl" };

/** A key spec as /help shows it: `ctrl+j` → `Ctrl+J`, `escape` → `Esc`. */
export const keyLabel = (spec: string): string =>
  spec
    .split("+")
    .map((p) => LABELS[p] ?? p.toUpperCase())
    .join("+");

/** The defaults, for screens with no settings. */
export const defaultKeybinds = (): Keybinds => resolveKeybinds(undefined);

/** Lines per mouse-wheel step: `tui.scroll_speed`, 1–20 (default 3). */
export function wheelLines(speed: number | undefined): number {
  if (speed === undefined || !Number.isFinite(speed)) return 3;
  return Math.min(20, Math.max(1, Math.round(speed)));
}

/** Mouse-wheel reporting: `ZEECHAT_MOUSE` (0/1) when set, else `tui.mouse`, else on. */
export function mouseEnabled(setting: boolean | undefined, env: NodeJS.ProcessEnv): boolean {
  const v = env.ZEECHAT_MOUSE;
  if (v === "0") return false;
  if (v === "1") return true;
  return setting ?? true;
}
