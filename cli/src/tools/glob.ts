import path from "node:path";
import type { Tool } from "../../../src/engine/tools/types";
import { errMessage, strArg, type FileToolDeps } from "./common";
import { guardPath, withoutHidden } from "./paths";

const LIMIT = 1000;

/** Joins a result path (relative to the searched folder, `/` separators) onto how that folder is shown. */
export function joinShown(shown: string, abs: string, inside: boolean, rel: string): string {
  if (!inside) return path.join(abs, rel);
  return shown === "." ? rel : `${shown}/${rel}`;
}

export function createGlobTool(deps: FileToolDeps): Tool {
  return {
    definition: {
      name: "glob",
      description:
        "Find files by name pattern, newest first. `*` matches within one folder level only: `*.ts` finds top-level files, use `**/*.ts` to search every subfolder (and `src/**/*.test.ts` for one subtree). Skips what .gitignore ignores.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern relative to `path`, e.g. \"**/*.tsx\"." },
          path: { type: "string", description: "Folder to search. Default: the project folder." },
        },
        required: ["pattern"],
      },
    },
    async run(args) {
      const pattern = strArg(args, "pattern");
      if (!pattern) return "Error: pattern is required";
      if (path.isAbsolute(pattern) || /^[a-zA-Z]:/.test(pattern) || pattern.split(/[\\/]/).includes("..")) {
        return "Error: pattern must be relative and cannot contain `..`; pass the folder to search as path";
      }
      const g = await guardPath(deps.root, deps.permissions, "glob", strArg(args, "path") || ".");
      if (!g.ok) return g.result;
      try {
        const r = await deps.host.invoke<{ files: string[]; truncated: boolean }>("fs_glob", {
          dir: g.abs,
          pattern,
          limit: LIMIT,
        });
        const { kept, note } = withoutHidden(deps.permissions, r.files, (f) => path.join(g.abs, f), "listed");
        const tail = note ? `\n\n${note}` : "";
        if (kept.length === 0) return `No files found.${tail}`;
        const out = kept.map((f) => joinShown(g.shown, g.abs, g.inside, f)).join("\n");
        return (r.truncated ? `${out}\n\n(results truncated at ${LIMIT}; narrow the pattern)` : out) + tail;
      } catch (e) {
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
