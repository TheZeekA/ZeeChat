import fs from "node:fs/promises";
import type { Tool } from "../../../src/engine/tools/types";
import { DEFAULT_OUTPUT_CAPS, errMessage, intArg, strArg, type FileToolDeps } from "./common";
import { guardPath } from "./paths";
import { readTextFile } from "./textfile";

const MAX_LINE_CHARS = 2000;

/**
 * A file's text as `read` returns it: numbered lines from `offset`, at most `limit` lines and
 * `maxBytes` bytes, long lines cut, and a `(showing lines …)` note when not all of it is shown.
 * `last` is the last line shown (0 for an empty file), `total` the file's line count.
 */
export function numberedLines(
  text: string,
  offset: number,
  limit: number,
  maxBytes: number,
): { result: string; last: number; total: number } | { error: string } {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  if (total === 0) return { result: "(empty file)", last: 0, total };
  if (offset > total) return { error: `offset ${offset} is past the end of the file (${total} lines)` };
  const end = Math.min(total, offset + limit - 1);
  const out: string[] = [];
  let bytes = 0;
  let last = offset - 1;
  for (let n = offset; n <= end; n++) {
    let line = lines[n - 1];
    if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS) + "… [line cut]";
    const row = `${n}\t${line}`;
    const size = Buffer.byteLength(row) + 1;
    if (bytes + size > maxBytes && out.length > 0) break;
    out.push(row);
    bytes += size;
    last = n;
  }
  let result = out.join("\n");
  if (offset > 1 || last < total) result += `\n\n(showing lines ${offset}–${last} of ${total})`;
  return { result, last, total };
}

export function createReadTool(deps: FileToolDeps): Tool {
  const { maxLines: DEFAULT_LIMIT, maxBytes: MAX_OUTPUT_BYTES } = deps.caps ?? DEFAULT_OUTPUT_CAPS;
  return {
    definition: {
      name: "read",
      description:
        `Read a text file. Returns lines as \`<line number>\\t<text>\` (numbers start at 1). Reads up to ${DEFAULT_LIMIT} lines from \`offset\`; use \`offset\`/\`limit\` for longer files. Lines over 2000 characters are cut. Refuses binary files.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, relative to the project folder or absolute." },
          offset: { type: "integer", description: "First line to read (1-based). Default 1." },
          limit: { type: "integer", description: `How many lines to read. Default ${DEFAULT_LIMIT}.` },
        },
        required: ["path"],
      },
    },
    async run(args) {
      const p = strArg(args, "path");
      if (!p) return "Error: path is required";
      const offset = Math.max(1, intArg(args, "offset") ?? 1);
      const limit = Math.max(1, intArg(args, "limit") ?? DEFAULT_LIMIT);
      const g = await guardPath(deps.root, deps.permissions, "read", p);
      if (!g.ok) return g.result;
      try {
        if ((await fs.stat(g.abs)).isDirectory()) return `Error: ${g.shown} is a folder; use list`;
        const { text } = await readTextFile(g.abs, { lenient: true });
        const r = numberedLines(text, offset, limit, MAX_OUTPUT_BYTES);
        return "error" in r ? `Error: ${r.error}` : r.result;
      } catch (e) {
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
