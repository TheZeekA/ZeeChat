import type { Tool } from "../../../src/engine/tools/types";
import { denialText } from "../permissions/types";
import { errMessage, strArg, type FileToolDeps } from "./common";
import { changeSummary, makeDiff } from "./diff";
import { guardPath } from "./paths";
import { changedText, readTextFile, unchangedSince, writeTextFile } from "./textfile";

type Eol = "\n" | "\r\n";

/** The line-ending style of `s`: CRLF, LF, or undefined when it has no line breaks or both kinds. */
function styleOf(s: string): Eol | undefined {
  const crlf = (s.match(/\r\n/g) ?? []).length;
  const all = (s.match(/\n/g) ?? []).length;
  if (all === 0) return undefined;
  if (crlf === all) return "\r\n";
  if (crlf === 0) return "\n";
  return undefined;
}

const toEol = (s: string, eol: Eol) => {
  const lf = s.replace(/\r\n/g, "\n");
  return eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
};

/** The line ending that ends the line containing `index` (the file's dominant style at the very end). */
function eolAt(text: string, index: number, fallback: Eol): Eol {
  const nl = text.indexOf("\n", index);
  if (nl < 0) return fallback;
  return nl > 0 && text.charCodeAt(nl - 1) === 13 ? "\r\n" : "\n";
}

function countOf(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

export function createEditTool(deps: FileToolDeps): Tool {
  return {
    definition: {
      name: "edit",
      description:
        "Replace an exact piece of text in an existing file. `old_string` must match the file exactly (including indentation) and only once, unless `replace_all` is set; include surrounding lines to make it unique. Read the file first. The file's line endings and encoding are kept. Use write to create a new file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, relative to the project folder or absolute." },
          old_string: { type: "string", description: "The exact text to replace." },
          new_string: { type: "string", description: "The text to put in its place." },
          replace_all: { type: "boolean", description: "Replace every occurrence. Default false." },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
    async run(args) {
      const p = strArg(args, "path");
      const oldStr = strArg(args, "old_string");
      const newStr = strArg(args, "new_string");
      if (!p) return "Error: path is required";
      if (!oldStr) return "Error: old_string is required and cannot be empty";
      if (newStr === undefined) return "Error: new_string is required";
      if (oldStr === newStr) return "Error: old_string and new_string are the same";
      const g = await guardPath(deps.root, deps.permissions, "edit", p);
      if (!g.ok) return g.result;
      try {
        const file = await readTextFile(g.abs);
        const { text } = file;

        // Exact first; then the model's LF text against CRLF lines (and the reverse).
        const lf = oldStr.replace(/\r\n/g, "\n");
        const candidates = [oldStr, lf.replace(/\n/g, "\r\n"), lf].filter((c, i, a) => a.indexOf(c) === i);
        let needle: string | undefined;
        let count = 0;
        for (const c of candidates) {
          count = countOf(text, c);
          if (count > 0) {
            needle = c;
            break;
          }
        }
        if (!needle) return "Error: old_string not found";
        if (count > 1 && args.replace_all !== true) {
          return `Error: old_string matches ${count} places; add context or set replace_all`;
        }

        // Splice each match; everything between matches is kept byte-for-byte.
        const matchStyle = styleOf(needle);
        let out = "";
        let from = 0;
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
          const eol = matchStyle ?? (styleOf(newStr) === undefined ? undefined : eolAt(text, i, file.eol));
          out += text.slice(from, i) + (eol ? toEol(newStr, eol) : newStr);
          from = i + needle.length;
          if (args.replace_all !== true) break;
        }
        out += text.slice(from);

        const { diff, added, removed } = makeDiff(g.shown, text, out);
        const d = await deps.permissions.askEdit(g.abs, diff);
        if (d.kind === "deny") return denialText(d);
        if (!(await unchangedSince(g.abs, file))) return changedText(g.shown);
        await writeTextFile(g.abs, out, { bom: file.bom, recorder: deps.recorder });
        const n = args.replace_all === true && count > 1 ? ` (${count} places)` : "";
        return `Edited ${g.shown}${n}: ${changeSummary(added, removed)}`;
      } catch (e) {
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
