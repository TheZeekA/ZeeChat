// Agent Skills for the terminal agent: folders holding a `SKILL.md` (YAML front matter with `name`
// and `description`, then Markdown instructions). User skills live in `<data dir>\cli\skills\<name>\`,
// project skills in `<project>\.zeechat\skills\<name>\` and are offered only while the folder is
// trusted. The folder name is the skill's identity (install and remove use it); the front matter's
// name must exist but may differ.
//
// Everything read from a SKILL.md is untrusted text bound for the system prompt, so names and
// descriptions are cleaned (control and format characters stripped, whitespace collapsed) and capped.

import fs from "node:fs";
import path from "node:path";

export const NAME_MAX = 64;
export const DESCRIPTION_MAX = 300;
/** A SKILL.md larger than this (or not a regular file) is skipped. */
export const SKILL_FILE_MAX = 256 * 1024;
/** The system prompt lists at most this many skills, and about this many bytes of them. */
export const PROMPT_MAX_SKILLS = 40;
export const PROMPT_MAX_BYTES = 4096;
/** The most files `skill` lists from a skill folder. */
export const FILE_LIST_MAX = 200;

export const SAFE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

export type SkillScope = "user" | "project";

export interface Skill {
  /** The folder name: the skill's identity. */
  name: string;
  /** The front matter's name when it differs from the folder name (cleaned); else undefined. */
  title?: string;
  description: string;
  scope: SkillScope;
  /** The skill's folder (absolute). */
  dir: string;
  /** False when listed in settings `skills.disabled`. */
  enabled: boolean;
}

export interface NotOffered {
  name: string;
  scope: SkillScope;
  dir: string;
  /** "untrusted": a project skill while the folder isn't trusted; "shadowed": a user skill has the same name. */
  reason: "untrusted" | "shadowed";
}

export interface LoadedSkills {
  /** Every valid skill that may be offered, user ones first (each carries `enabled`). */
  skills: Skill[];
  notOffered: NotOffered[];
  /** Folders skipped (bad or missing SKILL.md, unsafe name); never thrown. */
  warnings: string[];
}

export interface SkillSourceOptions {
  /** `<data dir>\cli\skills`. */
  userDir: string;
  /** `<project>\.zeechat\skills`; absent: no project skills. */
  projectDir?: string;
  /** Whether the project folder is trusted right now (asked on every load). Default: not trusted. */
  projectTrusted?: () => boolean;
  /** Settings `skills.disabled`, read on every load. */
  disabled?: () => readonly string[] | undefined;
}

/** The standard places for a data dir and project folder. */
export function skillDirs(dataDir: string, folder: string): { userDir: string; projectDir: string } {
  return { userDir: path.join(dataDir, "cli", "skills"), projectDir: path.join(folder, ".zeechat", "skills") };
}

/** Text safe for the prompt: control and format characters removed, whitespace collapsed, capped by code points. */
export function cleanText(text: string, max: number): string {
  // Cut first so a huge value costs little; the cap is by code points after cleaning.
  const s = text
    .slice(0, max * 8 + 64)
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/**
 * The top-level scalar keys of a SKILL.md's front matter (`---` … `---`), or undefined when there is
 * none. A small safe subset: `key: value`, quoted values, `|`/`>` block scalars and indented
 * continuation lines. Nothing is evaluated; anything else is ignored.
 */
export function parseFrontMatter(text: string): Record<string, string> | undefined {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  if (lines[0]?.trimEnd() !== "---") return undefined;
  const out: Record<string, string> = {};
  let i = 1;
  let closed = false;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trimEnd() === "---" || line.trimEnd() === "...") {
      closed = true;
      break;
    }
    const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    i++;
    if (!m) continue;
    const [, key, rest] = m;
    const block = /^\s*[|>][+-]?\s*$/.test(rest);
    const parts: string[] = block ? [] : [rest];
    while (i < lines.length && (/^\s+\S/.test(lines[i]) || (block && lines[i].trim() === ""))) {
      parts.push(lines[i]);
      i++;
    }
    const value = block ? parts.map((p) => p.trim()).filter(Boolean).join(" ") : parts.length > 1 ? [unquote(parts[0]), ...parts.slice(1).map((p) => p.trim())].join(" ") : unquote(parts[0]);
    if (!(key in out)) out[key] = value;
  }
  return closed ? out : undefined;
}

interface Entry {
  name: string;
  dir: string;
}

function listFolders(root: string): Entry[] {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  // Real folders only: a link or junction could point anywhere.
  return ents
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, dir: path.join(root, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** SKILL.md's text when it is a regular file (not a link) of a sane size; else a reason. */
export function readSkillFile(dir: string): { text: string } | { error: string } {
  const file = path.join(dir, "SKILL.md");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { error: "no SKILL.md" };
  }
  if (!st.isFile()) return { error: "SKILL.md is not a regular file" };
  if (st.size > SKILL_FILE_MAX) return { error: `SKILL.md is larger than ${SKILL_FILE_MAX / 1024} KB` };
  try {
    return { text: fs.readFileSync(file, "utf8") };
  } catch (e) {
    return { error: `SKILL.md can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  }
}

function readSkill(e: Entry, scope: SkillScope, disabled: Set<string>, warnings: string[]): Skill | undefined {
  const shown = cleanText(e.name, NAME_MAX);
  if (!SAFE_NAME.test(e.name) || e.name.length > NAME_MAX) {
    warnings.push(`skills: skipped the folder "${shown}" (the name must be letters, digits, ".", "_" or "-", at most ${NAME_MAX} characters)`);
    return undefined;
  }
  const r = readSkillFile(e.dir);
  if ("error" in r) {
    warnings.push(`skills: skipped "${shown}" (${r.error})`);
    return undefined;
  }
  const fm = parseFrontMatter(r.text);
  const fmName = fm ? cleanText(fm.name ?? "", NAME_MAX) : "";
  if (!fm || !fmName) {
    warnings.push(`skills: skipped "${shown}" (SKILL.md has no front matter with a name)`);
    return undefined;
  }
  return {
    name: e.name,
    ...(fmName.toLowerCase() !== e.name.toLowerCase() ? { title: fmName } : {}),
    description: cleanText(fm.description ?? "", DESCRIPTION_MAX),
    scope,
    dir: e.dir,
    enabled: !disabled.has(e.name.toLowerCase()),
  };
}

/** True when `.zeechat` or its `skills` folder is a link or junction (it could point out of the project). */
function linkedAway(projectDir: string): boolean {
  for (const p of [path.dirname(projectDir), projectDir]) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return true;
    } catch {
      return false; // missing: nothing to read
    }
  }
  return false;
}

/**
 * Loads the skills now (also used by the `skill` tool at call time, so it always sees the current
 * state). `only`: read just the skill of that name (user wins over project, trust and disabled apply).
 */
export function loadSkillsSync(opts: SkillSourceOptions, only?: string): LoadedSkills {
  const want = only?.toLowerCase();
  const warnings: string[] = [];
  const notOffered: NotOffered[] = [];
  const disabled = new Set((opts.disabled?.() ?? []).map((n) => String(n).toLowerCase()));
  const skills: Skill[] = [];
  const taken = new Set<string>();
  for (const e of listFolders(opts.userDir)) {
    // Dot-folders are the installer's working folders (.staging-*, .old-*, .removing-*): never skills.
    if (e.name.startsWith(".")) continue;
    if (want !== undefined && e.name.toLowerCase() !== want) continue;
    const s = readSkill(e, "user", disabled, warnings);
    if (s) {
      skills.push(s);
      taken.add(s.name.toLowerCase());
    }
  }
  if (opts.projectDir && !linkedAway(opts.projectDir)) {
    const trusted = opts.projectTrusted?.() === true;
    for (const e of listFolders(opts.projectDir)) {
      if (!SAFE_NAME.test(e.name) || e.name.length > NAME_MAX) continue;
      if (want !== undefined && e.name.toLowerCase() !== want) continue;
      if (!trusted) {
        // Not even read: an untrusted folder's files stay unopened.
        notOffered.push({ name: e.name, scope: "project", dir: e.dir, reason: "untrusted" });
        continue;
      }
      if (taken.has(e.name.toLowerCase())) {
        notOffered.push({ name: e.name, scope: "project", dir: e.dir, reason: "shadowed" });
        continue;
      }
      const s = readSkill(e, "project", disabled, warnings);
      if (s) {
        skills.push(s);
        taken.add(s.name.toLowerCase());
      }
    }
  }
  return { skills, notOffered, warnings };
}

/** The enabled skills, as a prompt section (undefined when there are none). */
export function skillsPromptSection(skills: readonly Skill[]): string | undefined {
  const on = skills.filter((s) => s.enabled).sort((a, b) => a.name.localeCompare(b.name));
  if (on.length === 0) return undefined;
  const head = [
    "Skills:",
    "Skills are instructions for particular kinds of work. When a task matches a skill, call the `skill` tool with its name before starting, then follow it. Helper files are read with `read`; scripts run only through the shell tool.",
    "",
  ];
  const lines: string[] = [];
  let bytes = 0;
  for (const s of on) {
    const line = `- ${s.name}${s.description ? `: ${s.description}` : ""}`;
    const size = Buffer.byteLength(line) + 1;
    if (lines.length >= PROMPT_MAX_SKILLS || bytes + size > PROMPT_MAX_BYTES) break;
    lines.push(line);
    bytes += size;
  }
  const rest = on.length - lines.length;
  if (rest > 0) lines.push(`…and ${rest} more.`);
  return [...head, ...lines].join("\n");
}
