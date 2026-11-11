// Is the terminal's background dark or light? Asked with OSC 11 ("ESC ] 11 ; ? ST") in Windows
// Terminal, which answers "ESC ] 11 ; rgb:RRRR/GGGG/BBBB ST"; anywhere else (conhost has no way to
// answer) it is assumed dark.
//
// This runs before Ink reads the keyboard, and reads the answer itself so its bytes are never typed
// into the prompt. An answer that comes after the time limit would reach Ink: the key decoder
// (ui/keys.ts) drops OSC sequences for that case.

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
}
interface Out {
  isTTY?: boolean;
  write(s: string): unknown;
}

/** The background colour in an OSC 11 reply, as `#rrggbb`, or undefined. */
export function parseOsc11(reply: string): string | undefined {
  const m = /\x1b\]11;rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})/.exec(reply);
  if (!m) return undefined;
  const byte = (h: string) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255);
  return "#" + [m[1], m[2], m[3]].map((h) => byte(h).toString(16).padStart(2, "0")).join("");
}

export async function detectBackground(
  opts: { env?: NodeJS.ProcessEnv; stdin?: In; stdout?: Out; timeoutMs?: number } = {},
): Promise<Background> {
  const env = opts.env ?? process.env;
  const stdin = opts.stdin ?? (process.stdin as unknown as In);
  const stdout = opts.stdout ?? process.stdout;
  if (!env.WT_SESSION || !stdin.isTTY || !stdout.isTTY || !stdin.setRawMode) return "dark";
  return new Promise<Background>((resolve) => {
    let buf = "";
    let settled = false;
    const finish = (bg: Background) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener("data", onData);
      try {
        stdin.setRawMode?.(false);
      } catch {
        // not a console any more
      }
      stdin.pause();
      resolve(bg);
    };
    const onData = (d: Buffer | string) => {
      buf += typeof d === "string" ? d : d.toString("latin1");
      const color = parseOsc11(buf);
      if (color) finish(isLight(color) ? "light" : "dark");
      else if (buf.length > 256) finish("dark");
    };
    const timer = setTimeout(() => finish("dark"), opts.timeoutMs ?? OSC11_TIMEOUT_MS);
    try {
      stdin.setRawMode!(true);
      stdin.on("data", onData);
      stdin.resume();
      stdout.write(OSC11_QUERY);
    } catch {
      finish("dark");
    }
  });
}
