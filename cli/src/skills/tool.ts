// The `skill` tool: returns a skill's SKILL.md and the list of its other files. Read-only. It checks
// again at call time that the skill still exists, is turned on and (project skills) that the folder
// is still trusted, so a skill removed or switched off after the prompt was built is refused at once.

import fs from "node:fs";
import path from "node:path";
import type { Tool } from "../../../src/engine/tools/types";
import { DEFAULT_OUTPUT_CAPS, strArg, type OutputCaps } from "../tools/common";
import { cleanText, FILE_LIST_MAX, loadSkillsSync, readSkillFile, type SkillSourceOptions } from "./load";

const MAX_DEPTH = 8;
/** Entries looked at in one listing, files or not. */
const MAX_VISITED = 2000;

/** Relative paths of the files under `dir` except the root SKILL.md; links are never followed. */
export function listSkillFiles(dir: string): { files: string[]; more: boolean } {
  const files: string[] = [];
  let more = false;
  let visited = 0;
  const walk = (cur: string, rel: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const e of ents) {
      if (more) return;
      if (++visited > MAX_VISITED) {
        more = true;
        return;
      }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) walk(path.join(cur, e.name), r, depth + 1);
      } else if (e.isFile()) {
        if (!rel && e.name.toLowerCase() === "skill.md") continue;
        if (files.length >= FILE_LIST_MAX) {
          more = true;
          return;
        }
        files.push(r);
      }
      // Symbolic links, junctions and other kinds are not listed.
    }
  };
  walk(dir, "", 0);
  return { files, more };
}

export function createSkillTool(source: SkillSourceOptions, caps: OutputCaps = DEFAULT_OUTPUT_CAPS): Tool {
  return {
    definition: {
      name: "skill",
      description:
        "Load a skill: instructions for a particular kind of work, from the Skills list in the system prompt. Call it with the skill's name before starting a matching task, then follow what it returns. Returns the skill's SKILL.md, its folder and the other files in it (read those with `read`).",
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "The skill's name, as listed." } },
        required: ["name"],
      },
    },
    async run(args) {
      const raw = strArg(args, "name")?.trim();
      if (!raw) return "Error: name is required";
      const shown = cleanText(raw, 64);
      const want = raw.toLowerCase();
      const loaded = loadSkillsSync(source, raw);
      const skill = loaded.skills.find((s) => s.name.toLowerCase() === want);
      if (!skill) {
        const held = loaded.notOffered.find((s) => s.name.toLowerCase() === want && s.reason === "untrusted");
        if (held) return `Error: the skill "${shown}" is in this project's folder, which isn't trusted, so it isn't available.`;
        return `Error: there is no skill named "${shown}" (it may have been removed). Use one from the Skills list.`;
      }
      if (!skill.enabled) return `Error: the skill "${skill.name}" is turned off in the settings (skills.disabled).`;
      const file = readSkillFile(skill.dir);
      if ("error" in file) return `Error: the skill "${skill.name}" can't be loaded: ${file.error}.`;
      let text = file.text.replace(/^﻿/, "");
      let cut = false;
      const srcLines = text.split(/\r?\n/);
      if (srcLines.length > caps.maxLines) {
        text = srcLines.slice(0, caps.maxLines).join("\n");
        cut = true;
      }
      if (Buffer.byteLength(text) > caps.maxBytes) {
        text = Buffer.from(text).subarray(0, caps.maxBytes).toString("utf8").replace(/�$/, "");
        cut = true;
      }
      if (cut) text += "\n\n[SKILL.md cut: too long]";
      // The file list counts against the same caps: it is trimmed to what is left.
      let linesLeft = caps.maxLines - text.split("\n").length;
      let bytesLeft = caps.maxBytes - Buffer.byteLength(text);
      const { files, more } = listSkillFiles(skill.dir);
      const listed: string[] = [];
      for (const f of files) {
        const row = `- ${cleanText(f, 200)}`;
        const size = Buffer.byteLength(row) + 1;
        if (linesLeft < 4 || bytesLeft < size + 200) break;
        listed.push(row);
        linesLeft--;
        bytesLeft -= size;
      }
      const unlisted = listed.length < files.length || more;
      const list = files.length
        ? ["", "Other files (relative to the folder; read them with `read`; run scripts only with the shell tool):", ...listed, ...(unlisted ? ["- …more files not listed"] : [])]
        : ["", "No other files."];
      return [`Skill: ${skill.name} (${skill.scope === "user" ? "yours" : "this project's"})`, `Folder: ${skill.dir}`, "", text.trimEnd(), ...list].join("\n");
    },
  };
}
