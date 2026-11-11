// "Show the file" on the trust screen: opens the file with $VISUAL, else $EDITOR, else Notepad,
// without waiting (the trust screen stays up). A folder (the command folder) opens in Explorer.

import { spawn } from "node:child_process";
import fs from "node:fs";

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

/** Starts the editor detached; any failure is ignored (the path is on screen to open by hand). */
export function openInEditor(file: string, env: NodeJS.ProcessEnv = process.env): void {
  let isDir = false;
  try {
    isDir = fs.statSync(file).isDirectory();
  } catch {
    // shown anyway
  }
  const { cmd, args } = isDir ? { cmd: "explorer.exe", args: [file] } : editorCommand(file, env);
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => {});
    child.unref();
  } catch {
    // not found or not runnable
  }
}
