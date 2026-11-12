// Turning a skill on or off from `/skills` (spec calls 9, 13): `skills.disabled` in the user's own
// settings file, written with the comment-preserving atomic writer `/theme` and `/mcp` use. The
// caller takes the new list into its in-memory settings at once, so the `skill` tool (which reads
// `settings.skills.disabled` on every call) refuses a turned-off skill immediately; the system
// prompt changes from the next /new.
//
// Settings arrays replace (a later file's `skills.disabled` wins whole), so when a project file or
// a flag sets the list, a change to the user's file would not apply here: that is refused with a
// clear message instead of quietly doing nothing.

import { readUserSetting, setUserSetting } from "../settings/writeSettings";

export interface SkillToggleOptions {
  /** The user's settings file. */
  userFile: string;
  /** A file that sets `skills.disabled` above the user's (its list wins here), if any. */
  overriddenBy?: () => string | undefined;
  /** The user's new list (undefined: none) once written: update the in-memory settings with it. */
  onChange(list: string[] | undefined): void;
}

/** Turns `name` on (`on`) or off in the user's `skills.disabled`; resolves once written and applied. */
export function skillToggler(opts: SkillToggleOptions): (name: string, on: boolean) => Promise<void> {
  return async (name, on) => {
    const over = opts.overriddenBy?.();
    if (over) throw new Error(`skills.disabled is set in ${over}, which wins in this folder; change it there.`);
    const raw = await readUserSetting(opts.userFile, ["skills", "disabled"]);
    const list = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    const key = name.toLowerCase();
    const kept = list.filter((n) => n.toLowerCase() !== key);
    const next = on ? kept : [...kept, name];
    await setUserSetting(opts.userFile, ["skills", "disabled"], next.length > 0 ? next : undefined);
    opts.onChange(next.length > 0 ? next : undefined);
  };
}
