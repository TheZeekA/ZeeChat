// The file list that opens after an `@` at a word start in the input: the project's files (and
// their folders) from the host's gitignore-aware `fs_glob`, fetched once per session, fuzzy
// matched against what follows the `@`. Up/Down move, Tab/Enter insert `@path` (quoted when it
// has spaces), Esc closes. Files a read deny/ask rule covers are never listed.

import { Box } from "ink";
import path from "node:path";
import { useEffect, useState } from "react";
import type { HostClient } from "../host/client";
import { rankPaths } from "./fuzzy";
import { useKeys, type KeyInfo } from "./keys";
import { StyledLine, clean, seg, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

/** Most files listed at once. */
export const PICKER_ROWS = 10;
/** Most files fetched from the host. */
const GLOB_LIMIT = 5000;
/** Control characters: such a name could not be shown or typed faithfully, so it is not offered. */
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

type Host = Pick<HostClient, "invoke">;

/** The folder's files, and whether fs_glob stopped at its limit. */
export interface FileList {
  files: string[];
  truncated: boolean;
}

/** The file list per host (one per session) and folder. */
const cache = new WeakMap<object, Map<string, Promise<FileList>>>();

/** The folder's files (relative, `/`-separated, newest first), fetched once per host and folder. */
export function loadFiles(host: Host, root: string): Promise<FileList> {
  let byRoot = cache.get(host);
  if (!byRoot) cache.set(host, (byRoot = new Map()));
  let files = byRoot.get(root);
  if (!files) {
    const mine = host
      .invoke<{ files: string[]; truncated?: boolean }>("fs_glob", { dir: root, pattern: "**/*", limit: GLOB_LIMIT })
      .then((r) => ({ files: r.files, truncated: !!r.truncated }));
    // A failure isn't kept: the next picker asks again.
    mine.catch(() => byRoot!.get(root) === mine && byRoot!.delete(root));
    byRoot.set(root, mine);
    files = mine;
  }
  return files;
}

/** Forgets the cached file lists (a fresh session lists the folder again). */
export function forgetFiles(host: Host): void {
  cache.delete(host);
}

/**
 * What the picker offers: the files, then the folders holding them (`src/`), leaving out what
 * `hidden` (the read deny/ask rules) covers and names with control characters.
 */
export function fileCandidates(root: string, files: string[], hidden?: (abs: string) => boolean): string[] {
  const shown = (rel: string) => !CONTROL.test(rel) && !hidden?.(path.join(root, rel));
  const kept = files.filter(shown);
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const f of kept) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/") + "/";
      if (seen.has(d)) continue;
      seen.add(d);
      if (shown(d.slice(0, -1))) dirs.push(d);
    }
  }
  return [...kept, ...dirs];
}

/** The text inserted for a picked path: `@rel`, or `@"rel"` when it has spaces. */
export const mentionText = (rel: string) => (/\s/.test(rel) ? `@"${rel}"` : `@${rel}`);

export interface PickerControl {
  /**
   * Inserts the highlighted file when Enter should: it was picked with Up/Down, or it isn't
   * already exactly what was typed. Otherwise false (Enter sends the message).
   */
  enter(): boolean;
}

export interface FilePickerProps {
  /** What follows the `@`. */
  query: string;
  root: string;
  host: Host;
  onPick(rel: string): void;
  onCancel(): void;
  /** True for a path a read deny/ask rule covers (`gate.readHidden`). */
  hidden?(abs: string): boolean;
  width?: number;
  /** Keys handled while true (default true). */
  active?: boolean;
  /** The input owns Enter (paste detection) and asks through this; without it the picker handles Enter. */
  control?: { current: PickerControl | null };
  /** Told how many rows the picker shows (0: no file matches, nothing to show). */
  onMatches?(n: number): void;
}

export function FilePicker({ query, root, host, onPick, onCancel, hidden, width = 80, active = true, control, onMatches }: FilePickerProps) {
  const g = useGlyphs();
  const [files, setFiles] = useState<FileList | undefined>(undefined);
  useEffect(() => {
    let live = true;
    loadFiles(host, root).then(
      (f) => live && setFiles(f),
      () => live && setFiles({ files: [], truncated: false }),
    );
    return () => {
      live = false;
    };
  }, [host, root]);

  const candidates = files ? fileCandidates(root, files.files, hidden) : [];
  const shown = rankPaths(query, candidates).slice(0, PICKER_ROWS);
  const [sel, setSel] = useState({ at: 0, moved: false });
  useEffect(() => setSel({ at: 0, moved: false }), [query]);
  const at = Math.min(sel.at, Math.max(0, shown.length - 1));
  /** The list stopped at fs_glob's limit: a file may be missing from it. */
  const note = !!files?.truncated && shown.length > 0;
  useEffect(() => {
    onMatches?.(shown.length + (note ? 1 : 0));
  }, [shown.length, note, onMatches]);
  useEffect(() => () => onMatches?.(0), [onMatches]);

  const enter = (): boolean => {
    const rel = shown[at];
    if (rel === undefined || (!sel.moved && rel === query)) return false;
    onPick(rel);
    return true;
  };
  if (control) control.current = { enter };
  useEffect(
    () => () => {
      if (control) control.current = null;
    },
    [control],
  );

  useKeys((k, info: KeyInfo) => {
    if (!shown.length) return;
    if (k.kind === "escape") onCancel();
    else if (k.kind === "up") setSel({ at: at > 0 ? at - 1 : shown.length - 1, moved: true });
    else if (k.kind === "down") setSel({ at: at < shown.length - 1 ? at + 1 : 0, moved: true });
    else if (k.kind === "tab") onPick(shown[at]);
    else if (k.kind === "enter" && !control && info.alone) enter();
  }, active);

  const lines: Line[] = shown.map((rel, i) => [
    seg(i === at ? `${g.marker} ` : "  ", { bold: true }),
    seg(truncate(clean(rel), Math.max(4, width - 2), g.ellipsis), i === at ? { bold: true } : {}),
  ]);
  if (note) lines.push([seg(`  (list truncated at ${GLOB_LIMIT} files)`, { dim: true })]);
  return (
    <Box flexDirection="column" width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
