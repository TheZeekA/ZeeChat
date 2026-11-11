// `@file` mentions: `@src/app.ts` in a message attaches that file to the turn. Text files are
// attached like `read` returns them (same caps), folders as a `list` listing, images as images
// when the model can see them. Every mention goes through the file tools' path guard: outside the
// folder it asks (`askOutside("mention", …)`), inside it obeys the read deny/ask rules. Anything
// not attached becomes a notice instead.

import fs from "node:fs/promises";
import path from "node:path";
import type { Part } from "../../../src/engine/types";
import type { HostClient } from "../host/client";
import type { PermissionGate } from "../permissions/types";
import { errMessage } from "../tools/common";
import { folderListing } from "../tools/list";
import { guardPath } from "../tools/paths";
import { numberedLines } from "../tools/read";
import { readTextFile } from "../tools/textfile";

/** Images over this size are not attached. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Fenced code blocks and inline code spans: no mentions inside them. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
/** `@path` at a word start (not an email: no word character, `@`, `.`, `\` or `/` just before it); `@"with spaces"`. */
const MENTION = /(?<![\w@.\\/])@("[^"\n]+"|[^\s`"]+)/g;
const count = (s: string, ch: string) => s.split(ch).length - 1;
const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * The path without the punctuation that ends a sentence after it: `.,;:!?` always, a closing
 * bracket only when the path has no matching opener (`@file(1).txt` keeps its `)`), and `'`
 * only when unpaired.
 */
function trimTrailing(p: string): string {
  for (;;) {
    const ch = p[p.length - 1];
    if (ch === undefined) return p;
    const strip = ".,;:!?".includes(ch)
      ? true
      : OPENER[ch]
        ? count(p, ch) > count(p, OPENER[ch])
        : ch === "'"
          ? count(p, "'") % 2 === 1
          : false;
    if (!strip) return p;
    p = p.slice(0, -1);
  }
}

/** A path for an XML-ish attribute: quotes can't end it early. */
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Whether `bytes` start with the signature of an image of type `mime`. */
function looksLike(mime: string, bytes: Buffer): boolean {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b);
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  switch (mime) {
    case "image/png":
      return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return starts([0xff, 0xd8, 0xff]);
    case "image/gif":
      return starts(ascii("GIF87a")) || starts(ascii("GIF89a"));
    case "image/webp":
      return starts(ascii("RIFF")) && starts(ascii("WEBP"), 8);
    default:
      return false;
  }
}

/** The paths mentioned in `text`, in order, without duplicates. */
export function findMentions(text: string): string[] {
  const plain = text.replace(CODE, (m) => " ".repeat(m.length));
  const out: string[] = [];
  for (const m of plain.matchAll(MENTION)) {
    let p = m[1];
    if (p.startsWith('"')) p = p.slice(1, -1);
    else p = trimTrailing(p);
    if (p.trim() && !out.includes(p)) out.push(p);
  }
  return out;
}

export interface MentionDeps {
  /** The project folder. */
  root: string;
  host: Pick<HostClient, "invoke">;
  gate: PermissionGate;
  /** The turn's model can see images. */
  vision: boolean;
  /** The read caps (settings `tool_output`). */
  toolOutput: { max_lines: number; max_bytes: number };
  /** The user stopped (Esc): no further mention is resolved or asked about. */
  signal?: AbortSignal;
}

export interface ResolvedMentions {
  /** What is attached to the user message. */
  parts: Part[];
  /** Why a mention was not attached. */
  notices: string[];
  /** One per attached part, for the transcript: `src/app.ts (312 lines)`. */
  labels: string[];
}

/** Resolves each mentioned path (relative to `root`, or absolute) to an attachment or a notice. */
export async function resolveMentions(paths: string[], deps: MentionDeps): Promise<ResolvedMentions> {
  const out: ResolvedMentions = { parts: [], notices: [], labels: [] };
  for (const p of paths) {
    if (deps.signal?.aborted) break;
    const g = await guardPath(deps.root, deps.gate, "mention", p);
    if (deps.signal?.aborted) break;
    if (!g.ok) {
      out.notices.push(`@${p} was not attached: ${g.result}`);
      continue;
    }
    try {
      const st = await fs.stat(g.abs);
      if (st.isDirectory()) {
        const { result, count } = await folderListing(deps.gate, g.abs);
        out.parts.push({ type: "text", text: `<folder path="${attr(g.shown)}">\n${result.replace(/<\/folder>/gi, "<\\/folder>")}\n</folder>` });
        out.labels.push(`${g.shown}/ (${count} entries)`);
        continue;
      }
      const mime = IMAGE_MIME[path.extname(g.abs).toLowerCase()];
      if (mime) {
        if (!deps.vision) out.notices.push(`@${p} is an image, and this model can't see images; not attached`);
        else if (st.size > MAX_IMAGE_BYTES) out.notices.push(`@${p} is larger than 5 MB; not attached`);
        else {
          const bytes = await fs.readFile(g.abs);
          if (!looksLike(mime, bytes)) out.notices.push(`@${p} is not a valid ${mime.slice(6).toUpperCase()} image; not attached`);
          else {
            out.parts.push({ type: "image", mime, data: bytes.toString("base64"), name: path.basename(g.abs) });
            out.labels.push(`${g.shown} (image)`);
          }
        }
        continue;
      }
      let text: string;
      try {
        text = (await readTextFile(g.abs, { lenient: true })).text;
      } catch (e) {
        const msg = errMessage(e);
        if (msg === "binary file" || msg.startsWith("unsupported encoding")) {
          out.notices.push(`@${p} is not a text file; not attached`);
          continue;
        }
        throw e;
      }
      const r = numberedLines(text, 1, Math.max(1, deps.toolOutput.max_lines), deps.toolOutput.max_bytes);
      if ("error" in r) throw new Error(r.error);
      out.parts.push({ type: "text", text: `<file path="${attr(g.shown)}">\n${r.result.replace(/<\/file>/gi, "<\\/file>")}\n</file>` });
      out.labels.push(r.last < r.total ? `${g.shown} (${r.last} of ${r.total} lines)` : `${g.shown} (${r.total} ${r.total === 1 ? "line" : "lines"})`);
    } catch (e) {
      out.notices.push(`@${p}: ${errMessage(e)}; not attached`);
    }
  }
  return out;
}
