// Project instructions: AGENTS.md (and friends) folded into the agent's system prompt once per
// session. Order: global AGENTS.md; then from the git root down to the start folder AGENTS.md,
// ZEECHAT.md (CLAUDE.md only where neither exists); then the settings files' `instructions` globs.

import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { projectFolder } from "../settings/discover";
import type { SettingsSource } from "../settings/load";
import { fileRefInside } from "../settings/substitute";
import type { ZSettings } from "../settings/schema";

export const INSTRUCTIONS_CAP = 32768;
export const FILE_CAP = 256 * 1024;
export const TRUNCATED = "[instructions truncated at 32 KB]";
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const MAX_WALK = 20000;

export interface LoadedInstructions {
  text: string;
  files: string[];
  warnings: string[];
}

export interface LoadInstructionsOptions {
  folder: string;
  dataDir: string;
  /** The effective settings (the per-file `instructions` come from `sources`). */
  settings: ZSettings;
  sources: SettingsSource[];
}

interface Found {
  file: string;
  label: string;
}

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The first folder at or above `folder` that has `.git` (file or folder); else `folder` alone. */
function gitRoot(folder: string): string {
  for (let dir = path.resolve(folder); ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(folder);
    dir = up;
  }
}

const hasMagic = (s: string) => /[*?[\]{}()!]/.test(s);

/** Files matched by one glob, walking only below its static base folder. */
function expandGlob(
  pattern: string,
  baseDir: string,
  /** Checked on the static base before anything is read; false: nothing is walked. */
  baseOk: (p: string) => boolean,
  warnings: string[],
): string[] {
  const abs = path.isAbsolute(pattern) ? pattern : path.join(baseDir, pattern);
  const segs = abs.split(/[\\/]+/);
  const i = segs.findIndex(hasMagic);
  if (i < 0) return baseOk(path.resolve(abs)) ? [path.resolve(abs)] : [];
  const base = segs.slice(0, i).join(path.sep) || path.sep;
  if (!baseOk(path.resolve(base))) return [];
  const rest = segs.slice(i).join("/");
  const match = picomatch(rest, { dot: true, nocase: true });
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (++seen > MAX_WALK) {
        if (seen === MAX_WALK + 1) warnings.push(`instructions: ${pattern} matched too many entries; stopped after ${MAX_WALK}`);
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile() && match(path.relative(base, full).split(path.sep).join("/"))) {
        out.push(full);
      }
    }
  };
  walk(path.resolve(base));
  return out;
}

export function loadInstructionsSync(opts: LoadInstructionsOptions): LoadedInstructions {
  const warnings: string[] = [];
  const found: Found[] = [];
  const seen = new Set<string>();
  const folder = path.resolve(opts.folder);
  const root = gitRoot(folder);
  const rel = (f: string) => {
    const r = path.relative(root, f);
    return r.split(/[\/]/)[0] === ".." || path.isAbsolute(r) ? f : r;
  };
  const add = (file: string, label: string) => {
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ file: path.resolve(file), label });
  };

  const globalFile = path.join(opts.dataDir, "cli", "AGENTS.md");
  if (isFile(globalFile)) add(globalFile, globalFile);

  // Git root down to the start folder.
  const chain: string[] = [];
  for (let dir = folder; ; ) {
    chain.unshift(dir);
    if (dir.toLowerCase() === root.toLowerCase()) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const dir of chain) {
    const names = ["AGENTS.md", "ZEECHAT.md"].filter((n) => isFile(path.join(dir, n)));
    if (names.length === 0 && isFile(path.join(dir, "CLAUDE.md"))) names.push("CLAUDE.md");
    for (const n of names) add(path.join(dir, n), rel(path.join(dir, n)));
  }

  // `instructions` entries, relative to the settings file that listed them.
  for (const s of opts.sources) {
    const list = s.settings.instructions;
    if (!list?.length) continue;
    const baseDir = s.scope === "global" ? path.dirname(path.resolve(s.path)) : projectFolder(s.path);
    for (const entry of list) {
      if (/^https?:\/\//i.test(entry)) {
        warnings.push(`instructions: URLs are not loaded yet (${entry})`);
        continue;
      }
      const guarded = s.scope !== "global" && !s.trusted;
      const outside = () =>
        warnings.push(`instructions: ${entry} is outside the project folder and the project isn't trusted; not read`);
      // Untrusted: checked lexically, then through links (real paths), before anything is read.
      const inside = (p: string) => !guarded || fileRefInside(p, baseDir, baseDir) !== undefined;
      const baseOk = (p: string) => {
        if (inside(p)) return true;
        outside();
        return false;
      };
      for (const file of expandGlob(entry, baseDir, baseOk, warnings)) {
        if (!inside(file)) {
          outside();
          continue;
        }
        if (isFile(file)) add(file, rel(file));
      }
    }
  }

  const files: string[] = [];
  const parts: string[] = [];
  for (const f of found) {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(f.file);
    } catch (e) {
      warnings.push(`instructions: couldn't read ${f.file} (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    if (buf.length > FILE_CAP) {
      warnings.push(`instructions: ${f.file} is over 256 KB; skipped`);
      continue;
    }
    const content = buf.toString("utf8").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
    files.push(f.file);
    parts.push(`## ${f.label}\n\n${content}`);
  }

  let text = parts.join("\n\n");
  if (Buffer.byteLength(text) > INSTRUCTIONS_CAP) {
    const marker = `\n\n${TRUNCATED}`;
    let cut = Buffer.from(text).subarray(0, INSTRUCTIONS_CAP - Buffer.byteLength(marker)).toString("utf8");
    while (cut.endsWith("�")) cut = cut.slice(0, -1);
    text = cut + marker;
    warnings.push("instructions: the instruction files are over 32 KB; the rest was cut");
  }
  return { text, files, warnings };
}

export async function loadInstructions(opts: LoadInstructionsOptions): Promise<LoadedInstructions> {
  return loadInstructionsSync(opts);
}

/** Sent by `/init`: an ordinary user turn; the write goes through the normal edit permission. */
export const INIT_PROMPT = [
  "Study this repository and write a concise AGENTS.md in the project root for future coding agents.",
  "Look at the layout, the manifest and config files, and any existing docs or instruction files (README, CLAUDE.md, contributing notes) before writing.",
  "Include: how to build, test and lint (exact commands); the project layout (what lives where); and the code conventions and gotchas that aren't obvious from reading the code.",
  "Keep it short and specific to this repo; no generic advice. If an AGENTS.md already exists, improve it rather than replacing it. Create or edit the file with your tools; the user will be asked to approve the change.",
].join("\n");
