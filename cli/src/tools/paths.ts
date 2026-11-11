// The path guard: is a path the model gave inside the project folder?
//
// "Inside" is decided on real paths: `..` is resolved, and symlinks/junctions are followed via
// `fs.realpath` of the nearest existing ancestor (the rest of a path that does not exist yet is
// appended). Windows paths compare case-insensitively, on separator boundaries.

import fs from "node:fs/promises";
import path from "node:path";
import { denialText, type PermissionGate } from "../permissions/types";

/** How many links a not-yet-existing path may pass through before we give up and call it outside. */
const MAX_LINKS = 40;

const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();

/** True when `p` is `root` or below it (both absolute). */
export function isInside(root: string, p: string): boolean {
  const r = norm(root);
  const q = norm(p);
  if (q === r) return true;
  // A drive root ("c:") keeps no trailing separator after norm; add one either way.
  return q.startsWith(r + path.sep) || q.startsWith(r + "/");
}

const isMissing = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** The real path of `abs`, following links in every existing part. `null` if it cannot be decided. */
async function realish(abs: string, depth = 0): Promise<string | null> {
  if (depth > MAX_LINKS) return null;
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (!isMissing(e)) return null;
    }
    // `cur` does not resolve. A dangling link still exists: follow it by hand.
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) {
        const target = path.resolve(path.dirname(cur), await fs.readlink(cur));
        return realish(rest.length ? path.join(target, ...[...rest].reverse()) : target, depth + 1);
      }
      return null; // exists but realpath failed: don't guess
    } catch (e) {
      if (!isMissing(e)) return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs; // nothing on the way exists (e.g. a missing drive): compare as given
    rest.push(path.basename(cur));
    cur = parent;
  }
}

/** Resolves `p` against `root` and decides whether it is inside it. `abs` is the real path. */
export async function resolvePath(root: string, p: string): Promise<{ abs: string; inside: boolean }> {
  const given = path.resolve(root, p);
  const realRoot = (await realish(path.resolve(root))) ?? path.resolve(root);
  const real = await realish(given);
  if (real === null) return { abs: given, inside: false };
  return { abs: real, inside: isInside(realRoot, real) };
}

/** How a path is shown to the model and the user: relative to the root when inside, else absolute. */
export function displayPath(root: string, abs: string, inside: boolean): string {
  if (!inside) return abs;
  const rel = path.relative(root, abs).split(path.sep).join("/");
  return rel || ".";
}

export type Guarded = { ok: true; abs: string; inside: boolean; shown: string } | { ok: false; result: string };

/** A UNC (`\\server\share`, `//server/share`) or device (`\\?\`, `\\.\`) path: touching it can reach the network. */
export const isUncOrDevice = (p: string) => /^[\\/]{2}/.test(p);

/**
 * Resolves a tool's path argument; outside the folder it asks the user (even for reads), inside it
 * checks read rules for the read-only tools, and turns a denial into the tool result.
 *
 * A path that is outside the folder as written (`..\..\x`, another drive, a UNC or device path)
 * is asked about before the file system is touched at all, so a denied `\\server\share\x` is
 * never contacted (no credentials leak to it); its real path is resolved only after an allow.
 * Paths inside as written are still checked on their real path (a junction out is caught).
 */
export async function guardPath(
  root: string,
  permissions: PermissionGate,
  tool: string,
  p: string,
): Promise<Guarded> {
  const lexRoot = path.resolve(root);
  const given = path.resolve(root, p);
  let askedOutside = false;
  const askOutside = async (file: string, via?: string): Promise<Guarded | undefined> => {
    askedOutside = true;
    const d = await (via === undefined ? permissions.askOutside(tool, file) : permissions.askOutside(tool, file, via));
    return d.kind === "deny" ? { ok: false, result: denialText(d) } : undefined;
  };
  // No file-system call before this check: a UNC or device path outside the root is asked first.
  if (isUncOrDevice(given) && !isInside(lexRoot, given)) {
    const denied = await askOutside(given);
    if (denied) return denied;
  }
  const realRoot = (await realish(lexRoot)) ?? lexRoot;
  if (!askedOutside && !isInside(lexRoot, given) && !isInside(realRoot, given)) {
    const denied = await askOutside(given);
    if (denied) return denied;
  }
  const real = await realish(given);
  const abs = real ?? given;
  const inside = real !== null && isInside(realRoot, real);
  if (!inside) {
    if (!askedOutside) {
      const denied = await askOutside(abs);
      if (denied) return denied;
    } else if (real !== null && norm(real) !== norm(given)) {
      // The allow was for the path as given; it leads through a link elsewhere. The target is
      // checked on its own (its rules, or a prompt naming `link → target`), and a deny wins.
      const denied = await askOutside(real, given);
      if (denied) return denied;
    }
  } else if (tool !== "edit" && tool !== "write" && permissions.askRead) {
    // Inside the folder reads are allowed unless a settings read rule denies or asks.
    const d = await permissions.askRead(tool, abs);
    if (d.kind === "deny") return { ok: false, result: denialText(d) };
  }
  return { ok: true, abs, inside, shown: displayPath(realRoot, abs, inside) };
}

/**
 * Leaves out of a search or listing the entries a read deny or ask rule covers (`absOf` gives each
 * one's path). The note (`verb`: "searched" or "listed") depends only on whether such rules exist,
 * never on what was found or left out, so the output can't reveal whether a hidden file matched.
 */
export function withoutHidden<T>(
  permissions: PermissionGate,
  items: T[],
  absOf: (item: T) => string,
  verb: "searched" | "listed",
): { kept: T[]; note: string } {
  const kept = permissions.readHidden ? items.filter((i) => !permissions.readHidden!(absOf(i))) : items;
  const note = permissions.hasReadLimits?.() ? `(Files hidden by your settings are not ${verb}.)` : "";
  return { kept, note };
}
