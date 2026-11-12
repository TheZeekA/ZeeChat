// Writing one setting in the user's own (global) settings file: `/theme`, and `/mcp` adding,
// removing, turning on and off servers. ZeeChat never writes a project file. The key is edited in
// place with jsonc-parser, so comments, formatting, key order and line endings elsewhere stay
// exactly as the user wrote them. The new text replaces the file atomically (a temp file in the
// same folder, then a rename), so an editor or a crash never sees half a file. A symbolic link is
// resolved first and its target replaced, so the link stays intact. A hard-linked settings file
// becomes a separate file once ZeeChat saves (the rename gives this name a new file; the other
// names keep the old content): never writing in place matters more, since a crash mid-write would
// leave the user's settings empty or cut short. Writes to one file run one after another, so two
// quick changes never lose each other.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { schemaPathFor, schemaUrl } from "./init";

export type SettingPath = (string | number)[];

/** The indentation the file already uses (default two spaces). */
function indentOf(text: string): { insertSpaces: boolean; tabSize: number } {
  const m = /^([ \t]+)["/]/m.exec(text);
  if (!m) return { insertSpaces: true, tabSize: 2 };
  if (m[1].startsWith("\t")) return { insertSpaces: false, tabSize: 1 };
  return { insertSpaces: true, tabSize: m[1].length };
}

type Rename = (from: string, to: string) => Promise<void>;

async function writeAtomic(file: string, text: string, rename: Rename): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await fs.writeFile(tmp, text, { flag: "wx" });
  try {
    await rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** The file's parsed contents (BOM dropped), or an error saying where it is broken. */
function parseSettings(file: string, body: string, hint: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const data: unknown = parse(body, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const before = body.slice(0, errors[0].offset);
    const line = before.split("\n").length;
    const col = errors[0].offset - (before.lastIndexOf("\n") + 1) + 1;
    throw new Error(`${file}:${line}:${col}: ${printParseErrorCode(errors[0].error)}; ${hint}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${file}: the settings file must be a JSON object`);
  return data as Record<string, unknown>;
}

/** Pending writes per (real) file path, lower-cased: each write waits for the one before. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(realFile: string, fn: () => Promise<T>): Promise<T> {
  const key = realFile.toLowerCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

export type SetSettingOptions = {
  /** `$schema` for a file created from nothing (default: the installed schema). */
  schema?: string;
  /** What the user should do after fixing a broken file (ends the error message). */
  hint?: string;
  /** Test seam: the final rename. */
  rename?: Rename;
};

/**
 * Sets `path` in the user's settings file to `value`; `undefined` removes the key. A missing file
 * is created with `$schema` (unless there is nothing to remove). A file that isn't valid JSONC (or
 * isn't an object) is left alone and the error says where, so a half-edited file is never rewritten.
 */
export async function setUserSetting(globalFile: string, at: SettingPath, value: unknown, opts: SetSettingOptions = {}): Promise<void> {
  const hint = opts.hint ?? "fix the file, then try again";
  const rename: Rename = opts.rename ?? ((a, b) => fs.rename(a, b));
  // A symbolic link (or junction) is followed, so the rename replaces its target and the link
  // stays; realpath fails only when the file (or a dangling link's target) is missing. The queue
  // is keyed by that real path, so writes through a link and its target wait for each other.
  const file = await fs.realpath(globalFile).catch(() => path.resolve(globalFile));
  return serialized(file, async () => {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      if (value === undefined) return;
      await fs.mkdir(path.dirname(file), { recursive: true });
      text = "";
    }
    const bom = text.charCodeAt(0) === 0xfeff ? "﻿" : "";
    let body = bom ? text.slice(1) : text;
    if (body.trim() === "") {
      if (value === undefined) return;
      body = `{\n  "$schema": ${JSON.stringify(opts.schema ?? schemaUrl(schemaPathFor()))}\n}\n`;
    }
    parseSettings(file, body, hint);
    const eol = body.includes("\r\n") ? "\r\n" : "\n";
    const edits = modify(body, at, value, { formattingOptions: { ...indentOf(body), eol } });
    if (edits.length === 0 && text === bom + body) return;
    await writeAtomic(file, bom + applyEdits(body, edits), rename);
  });
}

/** The value at `path` in the user's settings file as written there (undefined when absent or missing). */
export async function readUserSetting(globalFile: string, at: SettingPath): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(globalFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() === "") return undefined;
  let cur: unknown = parseSettings(globalFile, body, "fix the file, then try again");
  for (const k of at) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
}
