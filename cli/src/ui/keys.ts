// Keyboard input. Ink's own useInput hands over a chunk of several keys as one string, so text
// followed by Enter in one chunk (a paste, or fast typing) would not be seen as Enter. This reads
// Ink's raw input events (escape sequences already split off by Ink) and turns them into keys:
// - text with a line break followed by more text is a paste (never sent);
// - text ending in Enter is text then Enter (`trailing`, which the input waits on briefly in case
//   the paste continues in the next chunk);
// - bracketed paste (`ESC[200~` … `ESC[201~`, switched on by main) is always one paste.

import { useStdin } from "ink";
import { useEffect, useRef } from "react";

export type Key =
  | { kind: "text"; text: string; paste?: boolean }
  | { kind: "enter"; trailing?: boolean }
  /** Ctrl+J (a line feed), or Alt+Enter (`alt`). */
  | { kind: "newline"; alt?: boolean }
  /** Any other Ctrl+letter (lower case), for keybinds. */
  | { kind: "ctrl"; letter: string }
  /** A left-button press (SGR mouse report), 1-based screen column and row. Releases and drags are not keys. */
  | { kind: "click"; x: number; y: number }
  | {
      kind:
        | "backtab"
        | "backspace"
        | "delete"
        | "left"
        | "right"
        | "up"
        | "down"
        | "home"
        | "end"
        | "pageup"
        | "pagedown"
        | "wheelup"
        | "wheeldown"
        | "escape"
        | "ctrlc"
        | "tab"
        | "clearline";
    };

type Simple = Exclude<Key, { kind: "text" } | { kind: "enter" } | { kind: "newline" } | { kind: "ctrl" } | { kind: "click" }>["kind"];

const SEQUENCES: Record<string, Simple> = {
  "\x1b": "escape",
  "\x1b\x1b": "escape",
  "\x1b[Z": "backtab",
  "\x1b\x7f": "backspace",
  "\x1b[3~": "delete",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[1~": "home",
  "\x1b[7~": "home",
  "\x1b[4~": "end",
  "\x1b[8~": "end",
};
/**
 * A bracketed paste whose end marker never comes ends at the first event after PASTE_MAX_MS, or
 * once it holds PASTE_MAX_CHARS, so Esc and Ctrl+C are not swallowed for good.
 */
export const PASTE_MAX_MS = 1000;
export const PASTE_MAX_CHARS = 1_000_000;
/** The rest of a mouse report split across reads comes within this long (ms). */
export const MOUSE_SPLIT_MS = 50;

const ARROWS: Record<string, Simple> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };

/** Pasted text: line breaks as `\n`, tabs as spaces, no other control characters, no final break. */
function pasted(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/\n+$/, "");
}

export function createKeyDecoder() {
  let pasting = false;
  let buf = "";
  let pasteStart = 0;
  // A terminal's OSC reply (main asks for the background colour with OSC 11; a late answer would
  // otherwise be typed): "ESC ]" (as Ink splits it), "<digits>;<payload>", then BEL or "ESC \".
  let osc: "none" | "opened" | "payload" = "none";
  let oscStart = 0;
  // A mouse report split across reads: what has come of it, and when it started.
  let mouseBuf = "";
  let mouseStart = 0;
  // When a lone Escape last came in: a report split right after its ESC arrives as text starting `[<`.
  let lastEsc = -Infinity;

  function sequence(ev: string): Key[] {
    if (ev === "\x1b\r") return [{ kind: "newline", alt: true }];
    const simple = SEQUENCES[ev];
    if (simple) return [{ kind: simple }];
    const arrow = /^\x1b(?:\[|O|\[1;\d+)([ABCDHF])$/.exec(ev);
    if (arrow) return [{ kind: ARROWS[arrow[1]] }];
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(ev);
    if (mouse) {
      // A click is a plain left press (`M`; a release is `m`): a modifier (Shift, Alt, Ctrl) or motion bit means something else.
      if (Number(mouse[1]) === 0 && mouse[4] === "M") return [{ kind: "click", x: Number(mouse[2]), y: Number(mouse[3]) }];
      // The wheel ignores the modifier bits.
      const b = Number(mouse[1]) & ~(4 | 8 | 16);
      if (b === 64) return [{ kind: "wheelup" }];
      if (b === 65) return [{ kind: "wheeldown" }];
    }
    return [];
  }

  function text(ev: string): Key[] {
    if (ev === "\n") return [{ kind: "newline" }];
    if (/[\r\n][^\r\n]/.test(ev)) {
      const t = pasted(ev);
      return t ? [{ kind: "text", text: t, paste: true }] : [];
    }
    const out: Key[] = [];
    let run = "";
    let typed = false;
    const flush = () => {
      if (run) out.push({ kind: "text", text: run });
      run = "";
    };
    for (let i = 0; i < ev.length; i++) {
      const ch = ev[i];
      const code = ch.charCodeAt(0);
      if (code >= 32 && code !== 0x7f) {
        run += ch;
        typed = true;
        continue;
      }
      flush();
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && ev[i + 1] === "\n") i++;
        out.push(typed ? { kind: "enter", trailing: true } : { kind: "enter" });
      } else if (ch === "\x7f" || ch === "\b") out.push({ kind: "backspace" });
      else if (ch === "\x03") out.push({ kind: "ctrlc" });
      else if (ch === "\t") out.push({ kind: "tab" });
      else if (ch === "\x15") out.push({ kind: "clearline" });
      else if (ch === "\x01") out.push({ kind: "home" });
      else if (ch === "\x05") out.push({ kind: "end" });
      else if (code >= 1 && code <= 26) out.push({ kind: "ctrl", letter: String.fromCharCode(code + 96) });
    }
    flush();
    return out;
  }

  const api = {
    /** Keys in one raw input event from Ink. */
    decode(ev: string, now = Date.now()): Key[] {
      const endPaste = (): Key[] => {
        pasting = false;
        const t = pasted(buf);
        buf = "";
        return t ? [{ kind: "text", text: t, paste: true }] : [];
      };
      if (pasting) {
        if (ev === "\x1b[201~") return endPaste();
        // No end marker yet: past the time limit this event is a key again; past the size limit
        // it is the paste's last piece.
        if (now - pasteStart > PASTE_MAX_MS) return [...endPaste(), ...api.decode(ev, now)];
        buf += ev;
        return buf.length > PASTE_MAX_CHARS ? endPaste() : [];
      }
      if (osc !== "none") {
        const state = osc;
        osc = "none";
        if (now - oscStart <= PASTE_MAX_MS) {
          if (state === "payload" && ev === "\x1b\\") return [];
          const m = /^([0-9A-Za-z:;/]*)(\x07?)([\s\S]*)$/.exec(ev);
          const fits = m && (state === "payload" || /^\d+;/.test(m[1]));
          if (fits && m[2]) return m[3] ? api.decode(m[3], now) : [];
          if (fits && !m[3]) {
            osc = "payload";
            return [];
          }
        }
        // Not a reply after all: a lone Alt+] passes through as the key it is (decoded exactly as
        // before OSC replies were recognised), then this event is decoded normally.
        if (state === "opened") return [...sequence("\x1b]"), ...api.decode(ev, now)];
        // A reply that never ended: keys again.
      }
      if (mouseBuf !== "") {
        const buf = mouseBuf;
        mouseBuf = "";
        if (now - mouseStart <= MOUSE_SPLIT_MS && /^[\d;]*[Mm]?$/.test(ev) && ev !== "" && buf.length + ev.length <= 40) {
          const all = buf + ev;
          if (/[Mm]$/.test(all)) return sequence(all);
          mouseBuf = all;
          return [];
        }
        // Not the rest of a report after all: the fragment is dropped and this event read as itself.
      }
      const partial = /^\x1b\[<[\d;]*$/.test(ev) ? ev : now - lastEsc <= MOUSE_SPLIT_MS && /^\[<[\d;]*$/.test(ev) ? "\x1b" + ev : undefined;
      if (partial !== undefined) {
        mouseBuf = partial;
        mouseStart = now;
        return [];
      }
      if (now - lastEsc <= MOUSE_SPLIT_MS && /^\[<\d+;\d+;\d+[Mm]$/.test(ev)) return sequence("\x1b" + ev);
      if (ev === "\x1b]") {
        osc = "opened";
        oscStart = now;
        return [];
      }
      if (ev === "\x1b[200~") {
        pasting = true;
        pasteStart = now;
        buf = "";
        return [];
      }
      if (ev === "\x1b[201~") return [];
      if (ev === "\x1b") lastEsc = now;
      return ev.startsWith("\x1b") ? sequence(ev) : text(ev);
    },
  };
  return api;
}

/**
 * Enters closer together than this are one held key's auto-repeat (a keyboard's repeat interval is
 * ~33 ms; a deliberate second press takes longer).
 */
export const ENTER_REPEAT_MS = 100;

/** When the last Enter came in, through any `useKeys` listener (the app's own is always on). */
let lastEnter = -Infinity;

export function lastEnterAt(): number {
  return lastEnter;
}

/** Forgets every Enter so far (for tests). */
export function forgetEnters(): void {
  lastEnter = -Infinity;
}

/**
 * For a view that appears while a key may be held down (a permission prompt): `held(now)` is true
 * for an Enter that is the auto-repeat of an Enter held since before the view appeared — each one
 * under ENTER_REPEAT_MS after the one before, the first of them from before the view (`before`,
 * the last Enter then). `startsChain` makes this Enter the start of such a chain too (one the view
 * ignores anyway, e.g. inside a prompt's guard time, so its auto-repeat cannot answer once the
 * guard is over). Once the chain breaks, every later Enter is a real one.
 */
export function createHeldEnterFilter(before: number = lastEnterAt()): (now?: number, startsChain?: boolean) => boolean {
  let prev = before;
  let holding = Number.isFinite(before);
  return (now = Date.now(), startsChain = false) => {
    holding = startsChain || (holding && now - prev < ENTER_REPEAT_MS);
    prev = now;
    return holding;
  };
}

/** About the input event a key came in. */
export interface KeyInfo {
  /** The event held only this key: a real keypress, not part of typed-ahead or pasted text. */
  alone: boolean;
}

/**
 * For prompts: a key that is typing, not answering - text (typed, typed-ahead or pasted) other than
 * one lone digit, Backspace, or a new line. Prompts go back to their safe choice on it. While a
 * prompt is already in its "typed" state (`typed`), a lone digit and Tab count as typing too, so
 * "step 1" or a tab-completion can't pick an option: only Up/Down end that state (ruling R18).
 */
export function isTyping(k: Key, alone: boolean, typed = false): boolean {
  if (k.kind === "text") return typed || !(alone && !k.paste && /^[1-9]$/.test(k.text));
  if (k.kind === "tab") return typed;
  return k.kind === "backspace" || k.kind === "newline" || k.kind === "clearline";
}

/** Shown by a prompt in its "typed" state (rulings R17, R18): Enter answers nothing until Up/Down moves the selection. */
export const typedHint = (g: { up: string; down: string }) => `Your typing went to this prompt. Choose with ${g.up}/${g.down}, then Enter.`;

/** Calls `handler` with every key while `active` (raw mode on meanwhile). */
export function useKeys(handler: (k: Key, info: KeyInfo) => void, active = true): void {
  const { setRawMode, internal_eventEmitter: events } = useStdin();
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!active) return;
    setRawMode(true);
    return () => setRawMode(false);
  }, [active, setRawMode]);
  useEffect(() => {
    if (!active || !events) return;
    const decoder = createKeyDecoder();
    const onInput = (data: string) => {
      const keys = decoder.decode(data);
      const alone = keys.length === 1 && !(keys[0].kind === "text" && keys[0].paste);
      if (keys.some((k) => k.kind === "enter")) lastEnter = Date.now();
      for (const k of keys) ref.current(k, { alone });
    };
    events.on("input", onInput);
    return () => {
      events.removeListener("input", onInput);
    };
  }, [active, events]);
}
