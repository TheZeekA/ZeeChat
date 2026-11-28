// Deciding whether the trust screen is needed, and building the settings that apply: the global
// file is the user's own and always applies; the project file applies whole once its folder is
// trusted, otherwise only its safe settings do (spec "Trust"). Nothing from an untrusted project's
// risky parts (providers above all, R3) reaches the effective settings, and an untrusted project
// file is loaded without `{env:}` and with `{file:}` limited to the project folder (R4).

import path from "node:path";
import { projectFolder } from "../settings/discover";
import { loadSettings, type LoadedSettings, type LoadOptions, type SettingsSource } from "../settings/load";
import { mergeSettings } from "../settings/merge";
import { DEFAULTS, type ZSettings } from "../settings/schema";
import { PROJECT_AGENTS_DIR, PROJECT_COMMANDS_DIR, riskyParts, safeSettings, type RiskyPart } from "./risky";
import { partId, type TrustStatus, type TrustStore } from "./store";

export { projectFolder };

export interface TrustCheck {
  /** The folder trust is recorded for: the one holding the project file (above `.zeechat`). */
  folder: string;
  project?: SettingsSource;
  /** What "Show the file" opens: the project file, or the command folder when only command files are risky. */
  file: string;
  parts: RiskyPart[];
  status: TrustStatus;
  /** For "changed": only the new or different parts. */
  changed: RiskyPart[];
  /** Nothing risky here and neither this folder nor one above it has been answered for: ask once. */
  firstVisit?: boolean;
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export async function checkTrust(loaded: LoadedSettings, folder: string, store: TrustStore): Promise<TrustCheck> {
  const global = loaded.sources.find((s) => s.scope === "global");
  let project = loaded.sources.find((s) => s.scope === "project");
  // Started inside the data dir: the "project" file is the user's own global file.
  if (project && global && samePath(project.path, global.path)) project = undefined;
  const root = project ? projectFolder(project.path) : path.resolve(folder);
  const parts = await riskyParts(project?.settings ?? {}, root, {
    raw: project?.raw,
    fileDigests: project?.fileDigests,
    secrets: loaded.secretValues,
    file: project?.path,
  });
  const status = store.status(root, parts);
  const onlyCommandFiles = parts.length > 0 && parts.every((p) => p.key.startsWith("command-file:"));
  const onlyAgentFiles = parts.length > 0 && parts.every((p) => p.kind === "agent-file");
  return {
    folder: root,
    project,
    file: !project && parts.length === 0 ? root : project && !onlyCommandFiles && !onlyAgentFiles ? project.path : path.join(root, onlyAgentFiles ? PROJECT_AGENTS_DIR : PROJECT_COMMANDS_DIR),
    parts,
    status,
    changed: status === "changed" ? store.changedSince(root, parts) : [],
    ...(parts.length === 0 && !store.knows(root) ? { firstVisit: true } : {}),
  };
}

/** Defaults, the global file, the project file (whole when its source is trusted, else its safe settings), flags. */
export function effectiveSettings(loaded: LoadedSettings): ZSettings {
  const layers = loaded.sources.map((s) => (s.trusted ? s.settings : safeSettings(s.settings)));
  const merged = mergeSettings([DEFAULTS, ...layers]);
  // `skills.disabled` is the union of every file's list, not the last one's: a project (trusted or
  // not) can turn more skills off but never turn back on one the user turned off.
  const disabled = unionSkillsDisabled([DEFAULTS, ...layers]);
  if (merged.skills || disabled) {
    const { disabled: _last, ...rest } = merged.skills ?? {};
    merged.skills = disabled ? { ...rest, disabled } : rest;
  }
  return merged;
}

/** Every layer's `skills.disabled`, joined (case-insensitive, first spelling kept); undefined when empty. */
export function unionSkillsDisabled(layers: readonly Pick<ZSettings, "skills">[]): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of layers) {
    for (const n of l.skills?.disabled ?? []) {
      if (typeof n !== "string" || seen.has(n.toLowerCase())) continue;
      seen.add(n.toLowerCase());
      out.push(n);
    }
  }
  return out.length > 0 ? out : undefined;
}

/** What an untrusted project file asked for and didn't get, worth saying once at start. */
export function untrustedNotices(loaded: LoadedSettings): string[] {
  return loaded.sources
    .filter((s) => s.scope === "project" && !s.trusted)
    .flatMap((s) => [
      ...[...new Set(s.settings.disabled_providers ?? [])].map((name) => `${s.path} wants to hide provider ${name}; trust this folder to apply it.`),
      ...[...new Set(s.settings.mcp?.disabled ?? [])].map((name) => `${s.path} wants to hide MCP server ${name}; trust this folder to apply it.`),
    ]);
}

export type TrustAnswer = "trust" | "safe" | "cancel";

export interface ResolvedSettings {
  loaded: LoadedSettings;
  check: TrustCheck;
  /** "trusted": applied whole; "safe": the user chose safe settings (or trust could not be kept); "none": nothing to trust. */
  outcome: "trusted" | "safe" | "none";
  notices: string[];
}

/**
 * Loads the settings with the project untrusted, asks when the project has risky parts the folder
 * has not trusted, and only then loads the project file whole. If the file changed between the
 * answer and that second load (its risky parts no longer match what was trusted), it asks again.
 * Returns undefined when the user cancels.
 */
export async function resolveSettings(
  opts: Omit<LoadOptions, "trustProject">,
  store: TrustStore,
  ask: (check: TrustCheck) => Promise<TrustAnswer>,
): Promise<ResolvedSettings | undefined> {
  const notices: string[] = [];
  for (let round = 0; round < 3; round++) {
    const restricted = await loadSettings({ ...opts, trustProject: false });
    const check = await checkTrust(restricted, opts.folder, store);
    if (check.parts.length === 0 && !check.firstVisit) return { loaded: restricted, check, outcome: "none", notices };
    if (check.firstVisit) {
      // A new folder with nothing that can run programs: only "work here?". No safe-settings choice.
      if ((await ask(check)) !== "trust") return undefined;
      try {
        await store.trust(check.folder, []);
      } catch (e) {
        notices.push(`Couldn't save the trust for this folder (${e instanceof Error ? e.message : String(e)}); it applies this session only.`);
      }
      const whole = await loadSettings({ ...opts, trustProject: true });
      const again = await checkTrust(whole, opts.folder, store);
      if (again.parts.length === 0) return { loaded: whole, check: again, outcome: "trusted", notices };
      continue; // the file gained risky parts meanwhile: the full screen
    }
    if (check.status !== "trusted") {
      const answer = await ask(check);
      if (answer === "cancel") return undefined;
      if (answer === "safe") return { loaded: restricted, check, outcome: "safe", notices };
      try {
        await store.trust(check.folder, check.parts);
      } catch (e) {
        notices.push(`Couldn't save the trust for this folder (${e instanceof Error ? e.message : String(e)}); it applies this session only.`);
        // Trusted for this session: compare the second load against these parts directly.
        const whole = await loadSettings({ ...opts, trustProject: true });
        const again = await checkTrust(whole, opts.folder, store);
        if (sameParts(again.parts, check.parts)) return { loaded: whole, check: again, outcome: "trusted", notices };
        continue;
      }
    }
    const whole = await loadSettings({ ...opts, trustProject: true });
    const again = await checkTrust(whole, opts.folder, store);
    if (again.status === "trusted") return { loaded: whole, check: again, outcome: "trusted", notices };
    // The file changed after the answer: ask about the new version.
  }
  const restricted = await loadSettings({ ...opts, trustProject: false });
  notices.push("The project's settings kept changing while starting; using its safe settings only.");
  return { loaded: restricted, check: await checkTrust(restricted, opts.folder, store), outcome: "safe", notices };
}

function sameParts(a: RiskyPart[], b: RiskyPart[]): boolean {
  const ids = (x: RiskyPart[]) => x.map(partId).sort().join("\n\n");
  return ids(a) === ids(b);
}

/**
 * Whether the folder counts as trusted for "Always allow" on every prompt and auto-approve: the
 * user trusted it this time, or it has a trust record (the first-visit question was answered) and
 * safe settings weren't chosen. Worked out again on every `/config reload`.
 */
export function approvalsTrustedFor(resolved: Pick<ResolvedSettings, "outcome" | "check">, store: Pick<TrustStore, "knows">): boolean {
  if (resolved.outcome === "safe") return false;
  return resolved.outcome === "trusted" || store.knows(resolved.check.folder);
}

/**
 * Whether the header may run `git status` (for the dirty mark) in `folder`: unless the user chose
 * safe settings for it (R14, revised 2026-11-12). A folder whose settings have nothing to trust
 * never shows the trust screen, so it isn't treated as distrusted; git always runs with the
 * hardening in `ui/gitStatus.ts` (no fsmonitor, hooks or system config, and not at all when the
 * repository could name a filter driver or include). Worked out again on every `/config reload`.
 */
export function gitTrustedFor(resolved: Pick<ResolvedSettings, "outcome" | "check">, _store?: Pick<TrustStore, "has">, _folder?: string): boolean {
  return resolved.outcome !== "safe";
}
