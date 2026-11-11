// Finding the project settings file: walk up from the folder `zeechat` started in, stopping after
// the first git root. In each folder `.zeechat/settings.json` wins over `zeechat-terminal-settings.json`.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DOT_SETTINGS, SETTINGS_FILE } from "./schema";

const exists = (p: string) =>
  fs.stat(p).then(
    () => true,
    () => false,
  );

const isFile = (p: string) =>
  fs.stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/** The project folder for a project settings file (`<folder>\.zeechat\settings.json` → `<folder>`). */
export function projectFolder(settingsFile: string): string {
  const dir = path.dirname(path.resolve(settingsFile));
  return path.basename(dir).toLowerCase() === ".zeechat" ? path.dirname(dir) : dir;
}

/** The global settings file for a data dir (`<data dir>\cli\zeechat-terminal-settings.json`). */
export const globalSettingsPath = (dataDir: string) => path.join(dataDir, "cli", SETTINGS_FILE);

export async function findProjectSettings(folder: string): Promise<string | undefined> {
  let dir = path.resolve(folder);
  for (;;) {
    for (const name of [DOT_SETTINGS, SETTINGS_FILE]) {
      const p = path.join(dir, ...name.split("/"));
      if (await isFile(p)) return p;
    }
    if (await exists(path.join(dir, ".git"))) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The project a folder belongs to, for saved "Always allow" approvals: the folder of the project
 * settings file found by walking up (never a `--config` file, which can live anywhere), else the
 * nearest folder up from `folder` holding `.git`, else `folder` itself. A user folder or drive
 * root (a dotfiles repository, a stray settings file) is never used: it would make unrelated
 * projects below it share approvals.
 */
export async function projectRoot(folder: string, discoveredSettingsFile?: string, home: string = os.homedir()): Promise<string> {
  const start = path.resolve(folder);
  // The user folder, any folder above it (C:\Users) and drive roots.
  const homeDir = path.resolve(home);
  const tooBroad = (dir: string) => path.dirname(dir) === dir || (homeDir + path.sep).toLowerCase().startsWith((path.resolve(dir) + path.sep).toLowerCase());
  const usable = (dir: string) => !tooBroad(dir) && (start + path.sep).toLowerCase().startsWith((path.resolve(dir) + path.sep).toLowerCase());
  if (discoveredSettingsFile) {
    const dir = projectFolder(discoveredSettingsFile);
    if (usable(dir)) return dir;
  }
  for (let dir = start; ; ) {
    if (await exists(path.join(dir, ".git"))) return usable(dir) ? dir : start;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}
