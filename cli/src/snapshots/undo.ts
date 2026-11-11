// `/undo` and `/redo` of the agent's file changes (spec "Undo (snapshots)"). The recorder's index
// says what a turn changed; this puts files back. Hand edits are never overwritten without asking:
// a file is only written when it still holds what we expect (the agent's version for undo, the
// restored original for redo). Every conflict is asked about before anything is written, so Cancel
// leaves every file and the conversation as they were. Writes go straight to disk (atomic), not
// through the recorder: putting a file back is not a change of the agent's to record.

import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../config/state";
import type { PromptAnswer, PromptOption, PromptRequest } from "../permissions/types";
import { makeDiff } from "../tools/diff";

export type UndoResult =
  | { kind: "off" | "nothing" | "cancelled" }
  | {
      kind: "done";
      /** Files put back (paths relative to the folder when inside it). */
      restored: string[];
      /** Files changed by hand that the user chose to keep. */
      skipped: string[];
      /** Shell commands the removed turns ran: their effects are not undone. */
      commands: string[];
      /** The undone turn's message, for the input box (undo only). */
      userText?: string;
      /** Files that could not be put back (deleted since, a folder now, unreadable…), with why. */
      failed?: { path: string; reason: string }[];
      /** The session file couldn't be saved afterwards (masked reason): the stored session is stale. */
      saveError?: string;
    };

export type UndoAsk = (req: PromptRequest) => Promise<PromptAnswer>;

export const UNDO_OPTIONS: PromptOption[] = [
  { value: "restore", label: "Restore anyway" },
  { value: "skip", label: "Skip this file" },
  { value: "cancel", label: "Cancel" },
];

export const UNDO_COMMANDS_NOTE = "This turn also ran commands; their effects are not undone";

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** One file to put back: `want` is what it should hold afterwards, `expect` what it should hold now. */
export interface FileChange {
  path: string;
  /** The bytes to put back; undefined: the file should not exist. Load errors are reported. */
  want: () => Promise<Uint8Array | undefined>;
  /** sha256 of what the file should hold now; undefined: it should not exist. */
  expect: string | undefined;
}

export interface ApplyOptions {
  folder: string;
  changes: FileChange[];
  ask: UndoAsk;
  /** "undo" or "redo": the wording of the prompt. */
  mode: "undo" | "redo";
  /** Shell commands of the turn(s), named in the prompt. */
  commands: string[];
}

export interface ApplyResult {
  cancelled: boolean;
  /** Absolute paths now holding `want`. */
  restored: string[];
  skipped: string[];
  failed: { path: string; reason: string }[];
}

type Current = { kind: "absent" } | { kind: "folder" } | { kind: "file"; bytes: Buffer; hash: string } | { kind: "error"; reason: string };

async function current(abs: string): Promise<Current> {
  try {
    const st = await fsp.stat(abs);
    if (st.isDirectory()) return { kind: "folder" };
    const bytes = await fsp.readFile(abs);
    return { kind: "file", bytes, hash: sha256(bytes) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "error", reason: `it couldn't be read (${e instanceof Error ? e.message : String(e)})` };
  }
}

const hashOf = (c: Current) => (c.kind === "file" ? c.hash : c.kind === "absent" ? undefined : "?");
const text = (b: Uint8Array | undefined) => (b ? Buffer.from(b).toString("utf8") : "");

/** The path as the user knows it: relative when inside the folder. */
export function shown(folder: string, abs: string): string {
  const rel = path.relative(folder, abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
}

/**
 * Checks every file first (asking about each one changed by hand), then writes. Cancel (or any
 * answer other than restore/skip, e.g. the prompt closed) returns before anything is written.
 * Never throws: a file that can't be read, checked or written is reported in `failed`.
 */
export async function applyChanges(opts: ApplyOptions): Promise<ApplyResult> {
  const { folder, ask, mode } = opts;
  const out: ApplyResult = { cancelled: false, restored: [], skipped: [], failed: [] };
  const plan: { abs: string; want: Uint8Array | undefined; seen: string | undefined }[] = [];
  const note = opts.commands.length ? ` ${UNDO_COMMANDS_NOTE}.` : "";
  for (const c of opts.changes) {
    const name = shown(folder, c.path);
    let want: Uint8Array | undefined;
    try {
      want = await c.want();
    } catch (e) {
      out.failed.push({ path: c.path, reason: `its saved copy couldn't be read (${e instanceof Error ? e.message : String(e)})` });
      continue;
    }
    const now = await current(c.path);
    if (now.kind === "folder") {
      out.failed.push({ path: c.path, reason: "it is a folder now" });
      continue;
    }
    if (now.kind === "error") {
      out.failed.push({ path: c.path, reason: now.reason });
      continue;
    }
    const wantHash = want ? sha256(want) : undefined;
    // Already what it should be (the user put it back by hand, or the agent's change was a no-op).
    if (hashOf(now) === wantHash) {
      out.restored.push(c.path);
      continue;
    }
    if (hashOf(now) === c.expect) {
      plan.push({ abs: c.path, want, seen: c.expect });
      continue;
    }
    // Deleted by hand since: bringing back a file the user removed is not ours to do unasked, and
    // there is nothing to show a diff of; reported instead.
    if (now.kind === "absent") {
      out.failed.push({ path: c.path, reason: mode === "undo" ? "it was deleted after the agent's edit" : "it was deleted after the undo" });
      continue;
    }
    const title =
      mode === "undo"
        ? `${name} was changed by hand after the agent's edit. Put back the version from before the turn?${note}`
        : `${name} was changed after the undo. Put back the agent's version?${note}`;
    const detail = makeDiff(name, text(now.bytes), text(want)).diff;
    const a = await ask({ kind: "undo", title, detail, path: c.path, options: UNDO_OPTIONS });
    if (a.option === "restore") plan.push({ abs: c.path, want, seen: now.hash });
    else if (a.option === "skip") out.skipped.push(c.path);
    else return { cancelled: true, restored: [], skipped: [], failed: [] };
  }
  for (const p of plan) {
    // Checked again just before writing: a file changed while the prompts were open is not
    // overwritten unseen.
    const now = await current(p.abs);
    if (now.kind === "folder" || now.kind === "error" || hashOf(now) !== p.seen) {
      out.failed.push({ path: p.abs, reason: now.kind === "folder" ? "it is a folder now" : now.kind === "error" ? now.reason : "it changed while undoing" });
      continue;
    }
    try {
      if (p.want) await writeFileAtomic(p.abs, p.want);
      else await fsp.rm(p.abs, { force: true });
      out.restored.push(p.abs);
    } catch (e) {
      out.failed.push({ path: p.abs, reason: `it couldn't be written (${e instanceof Error ? e.message : String(e)})` });
    }
  }
  // In the turn's order, whatever order they were settled in.
  const order = new Map(opts.changes.map((c, i) => [c.path, i]));
  const byOrder = (a: string, b: string) => (order.get(a) ?? 0) - (order.get(b) ?? 0);
  out.restored.sort(byOrder);
  out.failed.sort((a, b) => byOrder(a.path, b.path));
  return out;
}
