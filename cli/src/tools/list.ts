import fs from "node:fs/promises";
import type { Tool } from "../../../src/engine/tools/types";
import { errMessage, strArg, type FileToolDeps } from "./common";
import path from "node:path";
import { guardPath, withoutHidden } from "./paths";

const MAX_ENTRIES = 1000;

/**
 * A folder's entries as `list` returns them (folders first with `/`, files hidden by read rules
 * left out, at most 1000). `count` is how many entries are shown. Throws like `fs.readdir`.
 */
export async function folderListing(permissions: FileToolDeps["permissions"], abs: string): Promise<{ result: string; count: number }> {
  const { kept: entries, note } = withoutHidden(permissions, await fs.readdir(abs, { withFileTypes: true }), (e) => path.join(abs, e.name), "listed");
  const tail = note ? `\n\n${note}` : "";
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort(byName);
  const files = entries.filter((e) => !e.isDirectory()).map((e) => e.name).sort(byName);
  const all = [...dirs.map((d) => d + "/"), ...files];
  if (all.length === 0) return { result: `(empty folder)${tail}`, count: 0 };
  const shown = all.slice(0, MAX_ENTRIES).join("\n");
  const count = Math.min(all.length, MAX_ENTRIES);
  return { result: (all.length > MAX_ENTRIES ? `${shown}\n\n(showing ${MAX_ENTRIES} of ${all.length} entries)` : shown) + tail, count };
}

export function createListTool(deps: FileToolDeps): Tool {
  return {
    definition: {
      name: "list",
      description:
        "List a folder's entries (not recursive). Folders come first and end with `/`. Use glob to find files at any depth.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Folder path, relative to the project folder or absolute. Default: the project folder." },
        },
      },
    },
    async run(args) {
      const g = await guardPath(deps.root, deps.permissions, "list", strArg(args, "path") || ".");
      if (!g.ok) return g.result;
      try {
        return (await folderListing(deps.permissions, g.abs)).result;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return `Error: ${g.shown} is a file; use read`;
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
