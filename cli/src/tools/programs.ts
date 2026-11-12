// Finding the programs zeechat starts (controller ruling R19): every child process is started by
// an absolute path. A bare name given to `spawn` is looked up by Windows/libuv in the current
// folder before the PATH, so a repository could plant `git.exe`, `taskkill.exe` or `pwsh.exe` and
// have it run. So names are resolved here, against absolute PATH folders only, and Windows' own
// tools come from `%SystemRoot%\System32`.

import fs from "node:fs";
import path from "node:path";

/**
 * A file that can be started. Microsoft Store apps (Store PowerShell 7, Python, winget) are reached
 * through App Execution Aliases: reparse points in `%LOCALAPPDATA%\Microsoft\WindowsApps` that
 * `stat` can't follow (EACCES/UNKNOWN) but `lstat` sees as links and `spawn` starts fine (final
 * review B). A dangling ordinary link fails with ENOENT instead and stays "not found".
 */
export const isFile = (p: string, fsImpl: Pick<typeof fs, "statSync" | "lstatSync"> = fs) => {
  try {
    return fsImpl.statSync(p).isFile();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "UNKNOWN") return false;
    try {
      return fsImpl.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  }
};

/** `%SystemRoot%` (absolute), else `C:\Windows`. */
export function systemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const r = env.SystemRoot || env.SYSTEMROOT || env.windir;
  return r && path.win32.isAbsolute(r) ? r : "C:\\Windows";
}

/** A Windows tool by full path: `%SystemRoot%\System32\<file>`. */
export const system32 = (file: string, env: NodeJS.ProcessEnv = process.env) => path.join(systemRoot(env), "System32", file);

/** `%NAME%` expanded from `env` (names case-insensitive); undefined when a variable is unknown or empty. */
function expandPercent(entry: string, env: NodeJS.ProcessEnv): string | undefined {
  let ok = true;
  const out = entry.replace(/%([^%]*)%/g, (_m, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    const v = name && key ? env[key] : undefined;
    if (!v) ok = false;
    return v ?? "";
  });
  return ok ? out : undefined;
}

/**
 * The absolute folders on the PATH (a relative entry such as `.` would search the project folder).
 * `%NAME%` in an entry is expanded from `env` (a registry PATH is often REG_EXPAND_SZ); an entry
 * with an unknown variable, or still relative after expanding, is skipped. For program lookup only.
 */
export function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? env.Path ?? "")
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .map((d) => (d.includes("%") ? expandPercent(d, env) : d))
    .filter((d): d is string => !!d && path.isAbsolute(d));
}

/**
 * `cmd` as an absolute file: as given when it is an absolute path, else in an absolute PATH folder;
 * tried as written when it has an extension, else with each PATHEXT extension (VS Code's `bin`
 * holds a shell script `code` beside `code.cmd`: the script can't be started). A relative path with
 * a folder (`.\x`, `bin\x`) is never resolved (it would be read against the current folder).
 */
export function findProgram(cmd: string, env: NodeJS.ProcessEnv, exts?: string[]): string | undefined {
  const pathExts = exts ?? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const tryExts = /\.[a-z0-9]+$/i.test(path.win32.basename(cmd)) ? ["", ...pathExts] : pathExts;
  let dirs: string[];
  if (/[\\/]/.test(cmd)) {
    if (!path.isAbsolute(cmd)) return undefined;
    dirs = [""];
  } else dirs = pathDirs(env);
  for (const dir of dirs) {
    for (const ext of tryExts) {
      const p = dir ? path.join(dir, cmd + ext) : cmd + ext;
      if (isFile(p)) return p;
    }
  }
  return undefined;
}

/**
 * A program `spawn` can start directly (no shell): `name` with an extension is looked up as is;
 * without one, as `.exe` then `.com` (a file with no extension or a `.cmd` shim can't be spawned).
 */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const hasExt = /\.[a-z0-9]+$/i.test(path.win32.basename(name));
  if (hasExt) {
    if (/[\\/]/.test(name)) return path.isAbsolute(name) && isFile(name) ? name : undefined;
    for (const dir of pathDirs(env)) if (isFile(path.join(dir, name))) return path.join(dir, name);
    return undefined;
  }
  for (const ext of [".exe", ".com"]) {
    const found = findExecutable(name + ext, env);
    if (found) return found;
  }
  return undefined;
}
