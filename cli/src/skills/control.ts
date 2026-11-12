// Turning a skill on or off from `/skills` (spec calls 9, 13): `skills.disabled` in the user's own
// settings file, written with the comment-preserving atomic writer `/theme` and `/mcp` use. The
// caller takes the new list into its in-memory settings at once, so the `skill` tool (which reads
// `settings.skills.disabled` on every call) refuses a turned-off skill immediately; the system
// prompt changes from the next /new.
//
// The effective `skills.disabled` is the union of every file's list (trust/apply.ts), so a project
// file can turn more skills off but never back on. Turning one on here writes your own file; when a
// project file (or a flag) also lists the name, the result says so: it stays off in this folder.

import { readUserSetting, setUserSetting } from "../settings/writeSettings";

export interface SkillToggleOptions {
  /** The user's settings file. */
  userFile: string;
  /** Another settings file (project, flag) whose `skills.disabled` lists `name`, if any. */
  disabledElsewhere?: (name: string) => string | undefined;
  /** The user's new list (undefined: none) once written: update the in-memory settings with it. */
  onChange(list: string[] | undefined): void;
}

/**
 * Turns `name` on (`on`) or off in the user's `skills.disabled`; resolves once written and applied,
 * with a note when another file still turns it off.
 */
export function skillToggler(opts: SkillToggleOptions): (name: string, on: boolean) => Promise<string | undefined> {
  return async (name, on) => {
    const raw = await readUserSetting(opts.userFile, ["skills", "disabled"]);
    const list = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    const key = name.toLowerCase();
    const kept = list.filter((n) => n.toLowerCase() !== key);
    const next = on ? kept : [...kept, name];
    await setUserSetting(opts.userFile, ["skills", "disabled"], next.length > 0 ? next : undefined);
    opts.onChange(next.length > 0 ? next : undefined);
    const other = on ? opts.disabledElsewhere?.(name) : undefined;
    return other ? `still turned off by ${other}` : undefined;
  };
}
