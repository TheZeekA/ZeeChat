// The Windows clipboard, written through `clip.exe` (started by its absolute path under
// %SystemRoot%\System32, no shell: controller ruling R19). The text goes in as UTF-16LE with a BOM
// so non-ASCII text survives whatever the console's code page is.

import { spawn } from "node:child_process";
import { system32 } from "../tools/programs";

export const CLIPBOARD_TIMEOUT_MS = 5000;

/** The part of a child process the writer uses (tests pass their own). */
export interface ClipChild {
  stdin: { write(chunk: Buffer): unknown; end(): unknown; on(ev: "error", fn: (e: Error) => void): unknown };
  on(ev: "error", fn: (e: Error) => void): unknown;
  on(ev: "close", fn: (code: number | null) => void): unknown;
  kill(): unknown;
}
export type ClipSpawn = (file: string, args: string[]) => ClipChild;

const realSpawn: ClipSpawn = (file, args) => spawn(file, args, { shell: false, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] }) as unknown as ClipChild;

/** What goes to clip.exe's stdin: a BOM, then the text as UTF-16LE. */
export const clipBytes = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

export interface ClipOptions {
  spawn?: ClipSpawn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Puts `text` on the clipboard; rejects with `Couldn't copy to the clipboard: …`. */
export function copyToClipboard(text: string, opts: ClipOptions = {}): Promise<void> {
  const file = system32("clip.exe", opts.env);
  const run = opts.spawn ?? realSpawn;
  const timeoutMs = opts.timeoutMs ?? CLIPBOARD_TIMEOUT_MS;
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let child: ClipChild | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err === undefined) return resolve();
      try {
        child?.kill();
      } catch {
        // already gone
      }
      reject(new Error(`Couldn't copy to the clipboard: ${err}`));
    };
    try {
      child = run(file, []);
    } catch (e) {
      return finish(e instanceof Error ? e.message : String(e));
    }
    timer = setTimeout(() => finish(`clip.exe didn't finish within ${Math.round(timeoutMs / 1000)} s.`), timeoutMs);
    child.on("error", (e) => finish((e as NodeJS.ErrnoException).code === "ENOENT" ? `${file} wasn't found.` : e.message));
    child.on("close", (code) => finish(code === 0 ? undefined : `clip.exe exited with code ${code ?? "?"}.`));
    // A write failing (EPIPE) shows as the exit code or error above.
    child.stdin.on("error", () => {});
    try {
      child.stdin.write(clipBytes(text));
      child.stdin.end();
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  });
}
