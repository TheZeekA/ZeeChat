// Deciding whether the trust screen is needed, and building the settings that apply: the global
// file is the user's own and always applies; the project file applies whole once its folder is
// trusted, otherwise only its safe settings do (spec "Trust"). Nothing from an untrusted project's
// risky parts (providers above all, R3) reaches the effective settings.

import path from "node:path";
import type { LoadedSettings, SettingsSource } from "../settings/load";
import { mergeSettings } from "../settings/merge";
import { DEFAULTS, type ZSettings } from "../settings/schema";
import { PROJECT_COMMANDS_DIR, riskyParts, safeSettings, type RiskyPart } from "./risky";
import type { TrustStatus, TrustStore } from "./store";

export interface TrustCheck {
  /** The folder trust is recorded for: the one holding the project file (above `.zeechat`). */
  folder: string;
  project?: SettingsSource;
  /** What "Show the file" opens: the project file, or the command folder when there is none. */
  file: string;
  parts: RiskyPart[];
  status: TrustStatus;
  /** For "changed": only the new or different parts. */
  changed: RiskyPart[];
}

/** The project folder for a project settings file (`<folder>\.zeechat\settings.json` → `<folder>`). */
export function projectFolder(settingsFile: string): string {
  const dir = path.dirname(settingsFile);
  return path.basename(dir).toLowerCase() === ".zeechat" ? path.dirname(dir) : dir;
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export async function checkTrust(loaded: LoadedSettings, folder: string, store: TrustStore): Promise<TrustCheck> {
  const global = loaded.sources.find((s) => s.scope === "global");
  let project = loaded.sources.find((s) => s.scope === "project");
  // Started inside the data dir: the "project" file is the user's own global file.
  if (project && global && samePath(project.path, global.path)) project = undefined;
  const root = project ? projectFolder(project.path) : path.resolve(folder);
  const parts = await riskyParts(project?.settings ?? {}, root, project?.raw);
  const status = store.status(root, parts);
  return {
    folder: root,
    project,
    file: project?.path ?? path.join(root, PROJECT_COMMANDS_DIR),
    parts,
    status,
    changed: status === "changed" ? store.changedSince(root, parts) : [],
  };
}

/** Defaults, the global file, the project file (whole when trusted, else its safe settings), flags. */
export function effectiveSettings(loaded: LoadedSettings, trusted: boolean): ZSettings {
  const layers = loaded.sources.map((s) => (s.scope === "project" && !trusted ? safeSettings(s.settings) : s.settings));
  return mergeSettings([DEFAULTS, ...layers]);
}
