// Reading and writing text files without disturbing them: the text is kept exactly as stored
// (line endings are not normalised), so an edit can splice bytes and leave every other line alone.
// `eol` is the file's dominant style, for content the model writes fresh.
//
// Every write by the file tools goes through `writeTextFile`, the single hook for undo snapshots.

import fs from "node:fs/promises";
import path from "node:path";

export interface TextFile {
  text: string;
  eol: "\n" | "\r\n";
  bom: boolean;
}

/** Bytes checked for a NUL when deciding a file is binary. */
const SNIFF_BYTES = 8 * 1024;

/** The dominant line ending of `text` ("\n" when there is none or a tie). */
export function dominantEol(text: string): "\n" | "\r\n" {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * Reads a UTF-8 text file. Throws `Error("binary file")`, `Error("unsupported encoding (UTF-16)")`, or
 * (unless `lenient`) `Error("unsupported encoding (not UTF-8)")` so an edit never rewrites bytes it
 * could not decode.
 */
export async function readTextFile(abs: string, opts: { lenient?: boolean } = {}): Promise<TextFile> {
  const buf = await fs.readFile(abs);
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    throw new Error("unsupported encoding (UTF-16)");
  }
  if (buf.subarray(0, SNIFF_BYTES).includes(0)) throw new Error("binary file");
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = bom ? buf.subarray(3) : buf;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: !opts.lenient, ignoreBOM: true }).decode(body);
  } catch {
    throw new Error("unsupported encoding (not UTF-8)");
  }
  return { text, eol: dominantEol(text), bom };
}

/** Writes `text` as UTF-8 exactly as given (plus a BOM when asked), creating parent folders. */
export async function writeTextFile(abs: string, text: string, opts: { bom: boolean }): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, (opts.bom ? "﻿" : "") + text, "utf8");
}
