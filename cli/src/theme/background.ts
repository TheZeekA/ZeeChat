// Is the terminal's background dark or light? Asked with OSC 11 ("ESC ] 11 ; ? ST") in Windows
// Terminal, which answers "ESC ] 11 ; rgb:RRRR/GGGG/BBBB ST"; anywhere else (conhost has no way to
// answer) it is assumed dark.
//
// This runs before Ink reads the keyboard, and reads the answer itself so its bytes are never typed
// into the prompt: an answer already under way at the time limit is read to its end (up to 1 s),
// and keys typed meanwhile are handed back to stdin for Ink. An answer that starts after the limit
// would reach Ink: the key decoder (ui/keys.ts) drops OSC sequences for that case.

import { isLight } from "./color";
import type { Background } from "./roles";

export const OSC11_QUERY = "\x1b]11;?\x1b\\";
export const OSC11_TIMEOUT_MS = 150;

interface In {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(ev: "data", f: (d: Buffer | string) => void): unknown;
  removeListener(ev: "data", f: (d: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
  unshift?(chunk: Buffer): unknown;
}
interface Out {
  isTTY?: boolean;
  write(s: string): unknown;
}

/** The background colour in an OSC 11 reply, as `#rrggbb`, or undefined. */
export function parseOsc11(reply: string): string | undefined {
  const m = /\x1b\]11;rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\x07|\x1b\\)/.exec(reply);
  if (!m) return undefined;
  const byte = (h: string) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255);
  return "#" + [m[1], m[2], m[3]].map((h) => byte(h).toString(16).padStart(2, "0")).join("");
}

/** How long a reply already under way (its `ESC ]` seen) may take in all before it is given up. */
export const OSC11_LATE_MS = 1000;

const OSC_DONE = /\x1b\](\d+;[^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/**
 * Asks (in Windows Terminal) and says whether the answer came: `detected` false means the
 * background was assumed dark. Bytes typed meanwhile are handed back to stdin (unshift) for Ink;
 * only the terminal's OSC replies are taken out.
 */
export function probeBackground(
  opts: { env?: NodeJS.ProcessEnv; stdin?: In; stdout?: Out; timeoutMs?: number; lateMs?: number } = {},
): Promise<{ background: Background; detected: boolean }> {
  const env = opts.env ?? process.env;
  const stdin = opts.stdin ?? (process.stdin as unknown as In);
  const stdout = opts.stdout ?? process.stdout;
  if (!env.WT_SESSION || !stdin.isTTY || !stdout.isTTY || !stdin.setRawMode) return Promise.resolve({ background: "dark", detected: false });
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (background: Background, detected: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener("data", onData);
      try {
        stdin.setRawMode?.(false);
      } catch {
        // not a console any more
      }
      // Everything but the replies (and an unfinished one) goes back to the input for Ink.
      let rest = buf.replace(OSC_DONE, "");
      const open = rest.lastIndexOf("\x1b]");
      if (open >= 0) rest = rest.slice(0, open);
      if (rest && stdin.unshift) stdin.unshift(Buffer.from(rest, "latin1"));
      stdin.pause();
      resolve({ background, detected });
    };
    const onData = (d: Buffer | string) => {
      buf += typeof d === "string" ? d : d.toString("latin1");
      const color = parseOsc11(buf);
      if (color) finish(isLight(color) ? "light" : "dark", true);
      else if (buf.length > 4096) finish("dark", false);
    };
    const started = Date.now();
    const lateMs = opts.lateMs ?? OSC11_LATE_MS;
    const onTimeout = () => {
      // A reply under way: keep reading it (up to `lateMs` in all) so it isn't typed.
      const open = buf.replace(OSC_DONE, "").lastIndexOf("\x1b]");
      const left = lateMs - (Date.now() - started);
      if (open >= 0 && left > 0) timer = setTimeout(onTimeout, Math.min(left, 50));
      else finish("dark", false);
    };
    timer = setTimeout(onTimeout, opts.timeoutMs ?? OSC11_TIMEOUT_MS);
    try {
      stdin.setRawMode!(true);
      stdin.on("data", onData);
      stdin.resume();
      stdout.write(OSC11_QUERY);
    } catch {
      finish("dark", false);
    }
  });
}

/** The background: detected in Windows Terminal (OSC 11, ≤ 150 ms), else assumed dark. */
export async function detectBackground(opts: Parameters<typeof probeBackground>[0] = {}): Promise<Background> {
  return (await probeBackground(opts)).background;
}
