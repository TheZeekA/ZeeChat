import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "../../../src/engine/tools/types";
import { errMessage, strArg, type FileToolDeps } from "./common";
import { joinShown } from "./glob";
import { guardPath, withoutHidden } from "./paths";

const LIMIT = 500;

/**
 * A glob (for the host's globset) matching exactly `name`: each glob character is put in a class
 * of its own (`[[]`, `[]]`, `[{]`, `[}]`, `[*]`, `[?]`). Backslash escapes are off on Windows, and
 * `!` is only special right after `[`, so it needs nothing.
 */
export function globLiteral(name: string): string {
  return name.replace(/[[\]{}*?]/g, (c) => `[${c}]`);
}

interface GrepResult {
  matches: Array<{ file: string; line: number; text: string }>;
  truncated: boolean;
}

export function createGrepTool(deps: FileToolDeps): Tool {
  return {
    definition: {
      name: "grep",
      description:
        "Search file contents with a regular expression (Rust regex syntax) in every file below `path`, skipping what .gitignore ignores and binary files. Returns `file:line: text` per match.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for." },
          path: { type: "string", description: "Folder (or single file) to search. Default: the project folder." },
          include: { type: "string", description: "Only search files matching this glob, e.g. \"*.ts\" or \"src/**/*.rs\"." },
          case_insensitive: { type: "boolean", description: "Ignore case. Default false." },
        },
        required: ["pattern"],
      },
    },
    async run(args) {
      const pattern = strArg(args, "pattern");
      if (!pattern) return "Error: pattern is required";
      const g = await guardPath(deps.root, deps.permissions, "grep", strArg(args, "path") || ".");
      if (!g.ok) return g.result;
      let dir = g.abs;
      let shown = g.shown;
      let include = strArg(args, "include") || undefined;
      let onlyFile: string | undefined;
      try {
        if ((await fs.stat(g.abs)).isFile()) {
          // A single file: search its folder for that name only.
          dir = path.dirname(g.abs);
          onlyFile = path.basename(g.abs);
          include = globLiteral(onlyFile);
          shown = g.inside ? path.posix.dirname(g.shown) : dir;
        }
      } catch {
        // Let the host report a missing folder.
      }
      try {
        const r = await deps.host.invoke<GrepResult>("fs_grep", {
          dir,
          pattern,
          ...(include ? { include } : {}),
          caseInsensitive: args.case_insensitive === true,
          limit: LIMIT,
        });
        const found = onlyFile ? r.matches.filter((m) => m.file === onlyFile) : r.matches;
        // Files a read deny/ask rule covers are left out, as a read of them would be refused.
        const { kept: matches, note } = withoutHidden(deps.permissions, found, (m) => path.join(dir, m.file), "searched");
        const tail = note ? `\n\n${note}` : "";
        if (matches.length === 0) return `No matches found.${tail}`;
        const out = matches.map((m) => `${joinShown(shown, dir, g.inside, m.file)}:${m.line}: ${m.text}`).join("\n");
        return (r.truncated ? `${out}\n\n(results truncated at ${LIMIT}; narrow the pattern or path)` : out) + tail;
      } catch (e) {
        const kind = (e as { kind?: string })?.kind;
        if (kind === "parse") return `Error: invalid regex: ${errMessage(e)}`;
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
