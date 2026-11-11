// "Show the file" on the trust screen: opens the file with $VISUAL, else $EDITOR, else Notepad,
// without waiting (the trust screen stays up). A folder (the command folder) opens in Explorer.
// Editors installed as `.cmd`/`.bat` shims (`code` is `code.cmd`) run through `cmd /c`; an editor
// that cannot be found or started falls back to Notepad.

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
  const dirs = /[\\/]/.test(cmd) ? [""] : (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = dir ? path.join(dir, cmd + ext) : cmd + ext;
      if (isFile(p)) return p;
    }
  }
  return undefined;
}

/** What to spawn for an editor command: `.cmd`/`.bat` through `cmd /d /c`; undefined when not found. */
export function launchSpec(cmd: string, args: string[], env: NodeJS.ProcessEnv): { cmd: string; args: string[] } | undefined {
  const found = findProgram(cmd, env);
  if (!found) return undefined;
  if (/\.(cmd|bat)$/i.test(found)) return { cmd: env.ComSpec || "cmd.exe", args: ["/d", "/c", found, ...args] };
  return { cmd: found, args };
}

function start(spec: { cmd: string; args: string[] }): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(spec.cmd, spec.args, { detached: true, stdio: "ignore" });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Starts the editor detached. True once it started; false when neither it nor Notepad could. */
export async function openInEditor(file: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  let isDir = false;
  try {
    isDir = fs.statSync(file).isDirectory();
  } catch {
    // opened anyway (the editor may create it)
  }
  if (isDir) return start({ cmd: "explorer.exe", args: [file] });
  const { cmd, args } = editorCommand(file, env);
  const spec = launchSpec(cmd, args, env);
  if (spec && (await start(spec))) return true;
  if (cmd === "notepad.exe") return false;
  return start({ cmd: "notepad.exe", args: [file] });
}
