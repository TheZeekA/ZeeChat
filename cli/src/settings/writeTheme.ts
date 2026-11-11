// `/theme` saving the pick: the only setting ZeeChat ever writes, and only in the global file
// (spec "Themes"). The `theme` key is edited in place with jsonc-parser, so comments, formatting,
// key order and line endings elsewhere stay exactly as the user wrote them. The new text replaces
// the file atomically (a temp file in the same folder, then a rename), so an editor or a crash
// never sees half a file.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { schemaPathFor, schemaUrl } from "./init";

/** The indentation the file already uses (default two spaces). */
function indentOf(text: string): { insertSpaces: boolean; tabSize: number } {
  const m = /^([ \t]+)["/]/m.exec(text);
  if (!m) return { insertSpaces: true, tabSize: 2 };
  if (m[1].startsWith("\t")) return { insertSpaces: false, tabSize: 1 };
  return { insertSpaces: true, tabSize: m[1].length };
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await fs.writeFile(tmp, text, { flag: "wx" });
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Sets `"theme"` in the global settings file. A missing file is created with `$schema` and the
 * theme. A file that isn't valid JSONC (or isn't an object) is left alone and the error says
 * where, so a half-edited file is never rewritten.
 */
export async function writeThemeSetting(globalFile: string, theme: string, schema: string = schemaUrl(schemaPathFor())): Promise<void> {
  let text: string;
  try {
    text = await fs.readFile(globalFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    await fs.mkdir(path.dirname(globalFile), { recursive: true });
    await writeAtomic(globalFile, `{\n  "$schema": ${JSON.stringify(schema)},\n  "theme": ${JSON.stringify(theme)}\n}\n`);
    return;
  }
  const bom = text.charCodeAt(0) === 0xfeff ? "﻿" : "";
  const body = bom ? text.slice(1) : text;
  const errors: ParseError[] = [];
  const data: unknown = parse(body, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const before = body.slice(0, errors[0].offset);
    const line = before.split("\n").length;
    const col = errors[0].offset - (before.lastIndexOf("\n") + 1) + 1;
    throw new Error(`${globalFile}:${line}:${col}: ${printParseErrorCode(errors[0].error)}; fix the file, then pick the theme again`);
  }
  if (body.trim() === "") {
    await writeAtomic(globalFile, `${bom}{\n  "theme": ${JSON.stringify(theme)}\n}\n`);
    return;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${globalFile}: the settings file must be a JSON object`);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const edits = modify(body, ["theme"], theme, { formattingOptions: { ...indentOf(body), eol } });
  await writeAtomic(globalFile, bom + applyEdits(body, edits));
}
