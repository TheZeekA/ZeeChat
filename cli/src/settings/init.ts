// `zeechat config init [--project]` and `zeechat config path` (spec "Schema and editor support").
//
// The starter file is JSONC: `$schema` points at the schema shipped next to zeechat.exe (an
// absolute `file:///` URL, so VS Code gives autocomplete wherever the file is), and every example
// is a comment, so a fresh file changes nothing until the user uncomments a line. Neither command
// ever overwrites a file.

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findProjectSettings, globalSettingsPath } from "./discover";
import { SETTINGS_FILE } from "./schema";

export const SCHEMA_FILE = "zeechat-terminal-settings.schema.json";

/**
 * Where the schema is: next to the exe in the SEA (`<install dir>\cli\`); in dev (`npm run cli`,
 * where the exe is node.exe running `cli\dist\dev\zeechat.cjs`) the repo's `cli\schema\`.
 */
export function schemaPathFor(execPath: string = process.execPath, script: string | undefined = process.argv[1]): string {
  const exe = path.win32.basename(execPath).toLowerCase();
  if ((exe === "node.exe" || exe === "node") && script) return path.win32.resolve(path.win32.dirname(script), "..", "..", "schema", SCHEMA_FILE);
  return path.win32.join(path.win32.dirname(execPath), SCHEMA_FILE);
}

/** `C:\a b\s.json` → `file:///C:/a%20b/s.json`. */
export function schemaUrl(schemaPath: string): string {
  return pathToFileURL(schemaPath).href;
}

/** A commented starter settings file. Uncommenting any example line keeps it valid. */
export function starterSettings(schemaPath: string, scope: "global" | "project"): string {
  const head =
    scope === "global"
      ? [
          "// ZeeChat terminal settings: yours, for every folder.",
          "// A project's own zeechat-terminal-settings.json (or .zeechat\\settings.json) is applied on top.",
        ]
      : [
          "// ZeeChat terminal settings for this folder, applied on top of your own.",
          "// Allow rules, MCP servers, shell settings and providers here apply only once you trust the folder.",
        ];
  return [
    ...head,
    "// Every setting is optional; remove the // in front of a line to use it. /config shows what is in effect.",
    "{",
    "  // The model: <provider name or id>/<model id>",
    '  // "model": "Claude/claude-opus-5-5",',
    "",
    "  // Permissions: per tool, \"allow\" | \"ask\" | \"deny\" for every use, or per pattern.",
    '  // "permissions": {',
    '  //   "shell": { "npm test*": "allow", "git push*": "ask" },',
    '  //   "edit": { "*.lock": "deny" }',
    "  // },",
    "",
    "  // Custom slash commands: /review runs this prompt.",
    '  // "commands": {',
    '  //   "review": { "description": "Review my changes", "template": "Review the output of `git diff` for bugs. $ARGUMENTS" }',
    "  // },",
    "",
    "  // The look: scarlet, ember, ocean, forest, graphite, paper (light consoles), high-contrast, terminal, auto (the default: scarlet on a dark console, paper on a light one).",
    ...(scope === "global" ? ["  // /theme saves your pick in this file (the only setting ZeeChat ever writes)."] : []),
    '  // "theme": "scarlet",',
    "",
    "  // The screen.",
    '  // "tui": { "mouse": true, "scroll_speed": 3, "show_thinking": "collapsed", "diff_style": "unified", "timestamps": false },',
    "",
    "  // Keys: submit, newline, stop and details (enter, escape, tab, shift+tab, ctrl+<letter>, alt+enter, pageup, pagedown, up, down).",
    '  // "keybinds": { "submit": "enter", "newline": "ctrl+j", "stop": "escape", "details": "tab" },',
    "",
    "  // Where your editor finds the descriptions and checks of these settings.",
    `  "$schema": ${JSON.stringify(schemaUrl(schemaPath))}`,
    "}",
    "",
  ].join("\n");
}

const exists = (p: string) =>
  fs.stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/**
 * Writes the starter file: the global one (`<data dir>\cli\…`), or with `project` the folder's
 * `zeechat-terminal-settings.json`. Never overwrites: `created` is false when a file is there.
 */
export async function configInit(o: { dataDir: string; folder: string; project: boolean; schemaPath?: string }): Promise<{ created: boolean; path: string }> {
  const file = o.project ? path.join(o.folder, SETTINGS_FILE) : globalSettingsPath(o.dataDir);
  return { created: await writeStarter(file, o.project ? "project" : "global", o.schemaPath), path: file };
}

/** Writes the starter file at `file` unless something is there; true when it wrote it. */
export async function writeStarter(file: string, scope: "global" | "project", schemaPath: string = schemaPathFor()): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(file, starterSettings(schemaPath, scope), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  return true;
}

/** `zeechat config path`: each settings file in effect here, with its scope, or `(none)`. */
export async function configPathLines(o: { dataDir: string; folder: string; configPath?: string }): Promise<string[]> {
  const global = globalSettingsPath(o.dataDir);
  const out = [(await exists(global)) ? `global   ${global}` : `global   (none; zeechat config init creates ${global})`];
  if (o.configPath) {
    const p = path.resolve(o.folder, o.configPath);
    out.push((await exists(p)) ? `project  ${p} (--config)` : `project  (none; --config file not found: ${p})`);
  } else {
    const p = await findProjectSettings(o.folder);
    out.push(p ? `project  ${p}` : "project  (none)");
  }
  return out;
}
