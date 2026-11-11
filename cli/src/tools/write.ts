import fs from "node:fs/promises";
import type { Tool } from "../../../src/engine/tools/types";
import { denialText } from "../permissions/types";
import { errMessage, strArg, type FileToolDeps } from "./common";
import { changeSummary, makeDiff } from "./diff";
import { guardPath } from "./paths";
import { changedText, readTextFile, unchangedSince, writeTextFile, type TextFile } from "./textfile";

const lineCount = (s: string) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));

export function createWriteTool(deps: FileToolDeps): Tool {
  return {
    definition: {
      name: "write",
      description:
        "Create a file, or replace a whole file's contents. Missing folders are created. An existing file keeps its line-ending style and encoding. Prefer edit for changing part of an existing file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, relative to the project folder or absolute." },
          content: { type: "string", description: "The complete new contents of the file." },
        },
        required: ["path", "content"],
      },
    },
    async run(args) {
      const p = strArg(args, "path");
      const content = strArg(args, "content");
      if (!p) return "Error: path is required";
      if (content === undefined) return "Error: content is required";
      const g = await guardPath(deps.root, deps.permissions, "write", p);
      if (!g.ok) return g.result;
      try {
        let existing: TextFile | undefined;
        try {
          const st = await fs.stat(g.abs);
          if (st.isDirectory()) return `Error: ${g.shown} is a folder`;
          existing = await readTextFile(g.abs);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }

        const lf = content.replace(/\r\n/g, "\n");
        if (!existing) {
          const d = await deps.permissions.askEdit(g.abs, lf, "write");
          if (d.kind === "deny") return denialText(d);
          if (!(await unchangedSince(g.abs, undefined))) return changedText(g.shown);
          await writeTextFile(g.abs, lf, { bom: false, recorder: deps.recorder });
          return `Created ${g.shown} (${lineCount(lf)} lines)`;
        }

        const text = existing.eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
        if (text === existing.text) return `No change: ${g.shown} already has this content`;
        const { diff, added, removed } = makeDiff(g.shown, existing.text, text);
        const d = await deps.permissions.askEdit(g.abs, diff, "write");
        if (d.kind === "deny") return denialText(d);
        if (!(await unchangedSince(g.abs, existing))) return changedText(g.shown);
        await writeTextFile(g.abs, text, { bom: existing.bom, recorder: deps.recorder });
        return `Wrote ${g.shown}: ${changeSummary(added, removed)}`;
      } catch (e) {
        return `Error: ${errMessage(e)}`;
      }
    },
  };
}
