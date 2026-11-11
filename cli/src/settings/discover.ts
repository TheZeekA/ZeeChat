// Finding the project settings file: walk up from the folder `zeechat` started in, stopping after
// the first git root. In each folder `.zeechat/settings.json` wins over `zeechat-terminal-settings.json`.

import fs from "node:fs/promises";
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
