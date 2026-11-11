// "Show the file" on the trust screen: opens the file with $VISUAL, else $EDITOR, else Notepad,
// without waiting (the trust screen stays up). A folder (the command folder) opens in Explorer.
// Editors installed as `.cmd`/`.bat` shims (`code` is `code.cmd`) run through `cmd /c`; an editor
// that cannot be found, is not safe to run through cmd, or fails to start falls back to Notepad
// (by full path, no shell). Nothing runs with the project folder as its working folder.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The editor and its arguments: `code --new-window`, or a quoted path with arguments after it. */
export function editorCommand(file: string, env: NodeJS.ProcessEnv): { cmd: string; args: string[] } {
  const editor = [env.VISUAL, env.EDITOR].map((e) => e?.trim()).find((e) => !!e);
  if (!editor) return { cmd: "notepad.exe", args: [file] };
  let cmd: string;
  let rest: string;
  if (editor.startsWith('"')) {
    const end = editor.indexOf('"', 1);
    cmd = end > 0 ? editor.slice(1, end) : editor.slice(1);
    rest = end > 0 ? editor.slice(end + 1) : "";
  } else {
    const space = editor.search(/\s/);
    cmd = space > 0 ? editor.slice(0, space) : editor;
    rest = space > 0 ? editor.slice(space) : "";
  }
  return { cmd, args: [...rest.split(/\s+/).filter(Boolean), file] };
}

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** `cmd` as a file: as given when it has a folder, else on PATH; tried with each PATHEXT extension. */
export function findProgram(cmd: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)];
  // Only absolute PATH entries: a relative one (".") would search the project folder.
  const dirs = /[\\/]/.test(cmd) ? [""] : (env.PATH ?? env.Path ?? "").split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = dir ? path.join(dir, cmd + ext) : cmd + ext;
      if (isFile(p)) return p;
    }
  }
  return undefined;
}

export interface LaunchSpec {
  cmd: string;
  args: string[];
  /** Never the project folder: cmd.exe and program lookup search the working folder first. */
  cwd: string;
  /** The arguments are one command line, passed as they are (cmd.exe's own quoting). */
  verbatim?: boolean;
  /** Its exit code says nothing (Explorer exits 1 after opening a window): started is enough. */
  anyExit?: boolean;
}

/** Characters cmd.exe treats specially even inside an argument Node did not quote. */
const CMD_META = /[&|<>^%!"()]/;

const windowsDir = (env: NodeJS.ProcessEnv) => env.SystemRoot || env.windir || "C:\\Windows";

/** A folder a project cannot write to: `%SystemRoot%\System32`. */
export function safeDir(env: NodeJS.ProcessEnv): string {
  return path.join(windowsDir(env), "System32");
}

/** Notepad by full path, started directly (no shell). */
export function notepadSpec(file: string, env: NodeJS.ProcessEnv): LaunchSpec {
  return { cmd: path.join(safeDir(env), "notepad.exe"), args: [file], cwd: safeDir(env) };
}

/**
 * What to spawn for an editor command, or undefined when it is not found or not safe. A `.cmd`/
 * `.bat` shim needs cmd.exe, which re-parses its arguments: it is used only when the shim path
 * and every argument are free of cmd metacharacters (a folder named `x&evil&y` would otherwise run
 * `evil`), else the caller opens the file in Notepad instead. The line is passed verbatim as
 * `cmd /d /s /c ""<shim>" "<arg>" …"`: with /s cmd strips only the outer pair of quotes, so a shim
 * and a file that both sit under folders with spaces (VS Code's `Microsoft VS Code\bin\code.cmd`)
 * stay one argument each.
 */
export function launchSpec(cmd: string, args: string[], env: NodeJS.ProcessEnv): LaunchSpec | undefined {
  const found = findProgram(cmd, env);
  if (!found) return undefined;
  const cwd = safeDir(env);
  if (/\.(cmd|bat)$/i.test(found)) {
    if ([found, ...args].some((a) => CMD_META.test(a))) return undefined;
    const line = [found, ...args].map((a) => `"${a}"`).join(" ");
    return { cmd: env.ComSpec || path.join(cwd, "cmd.exe"), args: ["/d", "/s", "/c", `"${line}"`], cwd, verbatim: true };
  }
  return { cmd: found, args, cwd };
}

/** What to try, in order, to show `file`: the editor (when found and safe), then Notepad; a folder opens in Explorer. */
export function openPlan(file: string, env: NodeJS.ProcessEnv, isDir: boolean): LaunchSpec[] {
  if (isDir) return [{ cmd: path.join(windowsDir(env), "explorer.exe"), args: [file], cwd: safeDir(env), anyExit: true }];
  const { cmd, args } = editorCommand(file, env);
  const plan: LaunchSpec[] = [];
  if (cmd !== "notepad.exe") {
    const spec = launchSpec(cmd, args, env);
    if (spec) plan.push(spec);
  }
  plan.push(notepadSpec(file, env));
  return plan;
}

/**
 * How long a started editor is watched for failing: a shim that can't find its program exits
 * non-zero at once; a GUI editor's launcher exits 0 (or keeps running) once its window is up.
 */
export const START_WATCH_MS = 2000;

/**
 * Starts `spec` detached. True when it is still running after START_WATCH_MS or exited 0 before;
 * false when it could not start or exited with an error (so the caller falls back to Notepad and
 * never says "Opened" for nothing).
 */
export function start(spec: LaunchSpec, watchMs = START_WATCH_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    try {
      const child = spawn(spec.cmd, spec.args, {
        cwd: spec.cwd,
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: false,
        ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0 || !!spec.anyExit));
      child.once("spawn", () => {
        if (spec.anyExit) {
          child.unref();
          return finish(true);
        }
        const t = setTimeout(() => {
          child.unref();
          finish(true);
        }, watchMs);
        t.unref?.();
      });
    } catch {
      finish(false);
    }
  });
}

/**
 * Starts the editor detached. True once something started; false when nothing could. `starter`
 * is for tests.
 */
export async function openInEditor(file: string, env: NodeJS.ProcessEnv = process.env, starter: (spec: LaunchSpec) => Promise<boolean> = start): Promise<boolean> {
  let isDir = false;
  try {
    isDir = fs.statSync(file).isDirectory();
  } catch {
    // opened anyway (the editor may create it)
  }
  for (const spec of openPlan(file, env, isDir)) if (await starter(spec)) return true;
  return false;
}
