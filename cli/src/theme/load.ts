// The themes on offer: the built-ins, then the user's own (`<data dir>\cli\themes\*.json`), then the
// project's (`.zeechat\themes\*.json`). A theme file is only colours, so a project's themes load
// whether or not the folder is trusted; but as for an untrusted project's command files, a theme
// file is read only when it is inside the project folder after resolving links.
//
// A theme file is untrusted input, checked strictly:
//   { "name": "my-theme", "roles": { "accent": "#FF1744", "error": { "dark": "brightRed", "light": "red" } } }
// `name` is optional (the file name without `.json`); roles left out come from scarlet; an unknown
// role is warned about and ignored; any other mistake skips the file with a warning.

import fs from "node:fs/promises";
import path from "node:path";
import { clean } from "../ui/lines";
import { fileRefInside } from "../settings/substitute";
import { BUILTIN_THEMES, DEFAULT_THEME } from "./builtin";
import { isColorValue } from "./color";
import { isRole, type Role, type RoleValue, type Theme } from "./roles";

/** Theme files bigger than this are skipped. */
const MAX_THEME_BYTES = 64 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const show = (s: string) => JSON.stringify(clean(s).slice(0, 80));

function roleValue(v: unknown): RoleValue | undefined {
  if (isColorValue(v)) return v;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const keys = Object.keys(v);
    const o = v as Record<string, unknown>;
    if (keys.length === 2 && isColorValue(o.dark) && isColorValue(o.light)) return { dark: o.dark, light: o.light };
  }
  return undefined;
}

/**
 * One theme file's text. `fallbackName` is used when the file has no `name`. Returns no theme (and
 * a warning) when anything is wrong; unknown roles only warn.
 */
export function parseTheme(text: string, fallbackName: string): { theme?: Theme; warnings: string[] } {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    return { warnings: [`isn't valid JSON (${clean(e instanceof Error ? e.message : String(e))})`] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { warnings: ["must be a JSON object with \"roles\""] };
  const o = data as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "name" && k !== "roles" && k !== "$schema") warnings.push(`unknown key ${show(k)} ignored`);
  const name = o.name === undefined ? fallbackName : o.name;
  if (typeof name !== "string" || !NAME.test(name)) {
    return { warnings: [`"name" must be 1–64 letters, digits, ".", "-" or "_"`] };
  }
  const rolesIn = o.roles;
  if (!rolesIn || typeof rolesIn !== "object" || Array.isArray(rolesIn)) return { warnings: ["\"roles\" must be an object"] };
  const roles: Record<Role, RoleValue> = { ...DEFAULT_THEME.roles };
  for (const [k, v] of Object.entries(rolesIn)) {
    if (!isRole(k)) {
      warnings.push(`unknown role ${show(k)} ignored`);
      continue;
    }
    const rv = roleValue(v);
    if (rv === undefined) {
      return {
        warnings: [`role "${k}" must be "#rrggbb", an ANSI colour name (red, brightRed, gray, …), "none", or {"dark": …, "light": …}`],
      };
    }
    roles[k] = rv;
  }
  return { theme: { name, roles }, warnings };
}

async function themeFiles(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((f) => f.toLowerCase().endsWith(".json")).sort();
  } catch {
    return [];
  }
}

export interface LoadThemesOptions {
  dataDir: string;
  /** The project folder (the one its settings belong to). */
  folder: string;
}

export async function loadThemes(opts: LoadThemesOptions): Promise<{ themes: Theme[]; warnings: string[] }> {
  const themes: Theme[] = [...BUILTIN_THEMES];
  const warnings: string[] = [];
  const dirs: Array<{ dir: string; guard?: string }> = [
    { dir: path.join(opts.dataDir, "cli", "themes") },
    { dir: path.join(opts.folder, ".zeechat", "themes"), guard: opts.folder },
  ];
  for (const { dir, guard } of dirs) {
    for (const f of await themeFiles(dir)) {
      const file = path.join(dir, f);
      if (guard !== undefined && fileRefInside(file, guard, guard) === undefined) {
        warnings.push(`${file}: links outside the project folder; theme not read.`);
        continue;
      }
      let text: string;
      try {
        const st = await fs.stat(file);
        if (!st.isFile()) continue;
        if (st.size > MAX_THEME_BYTES) {
          warnings.push(`${file}: theme file is over 64 KB; skipped.`);
          continue;
        }
        text = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      const r = parseTheme(text, f.slice(0, -".json".length));
      if (!r.theme) {
        warnings.push(`${file}: theme skipped: ${r.warnings.join("; ")}.`);
        continue;
      }
      for (const w of r.warnings) warnings.push(`${file}: ${w}.`);
      const taken = themes.find((t) => t.name.toLowerCase() === r.theme!.name.toLowerCase());
      if (taken) {
        warnings.push(`${file}: a theme named "${r.theme.name}" already exists; skipped.`);
        continue;
      }
      themes.push(r.theme);
    }
  }
  return { themes, warnings };
}
