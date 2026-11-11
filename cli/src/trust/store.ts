// Trusted folders, `<data dir>\cli\trust.json`:
// `{ "<lower-case folder>": { "hash": "<sha256 of the sorted part keys and labels>", "parts": [...] } }`.
// A folder is trusted for the risky parts it had when the user chose Trust; a part that is new or
// different since then brings the trust screen back.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../config/state";
import { folderKey } from "../permissions/store";
import type { RiskyPart } from "./risky";

export type TrustStatus = "trusted" | "untrusted" | "changed";

interface Entry {
  hash: string;
  parts: RiskyPart[];
}

const KINDS = new Set(["allow-rule", "mcp-server", "shell", "command-agent", "agent-file", "provider", "plugin", "lsp", "formatter", "substitution"]);

/** What trust compares: the part's id (hash of key and unmasked label), else its key and label. */
export const partId = (p: RiskyPart) => p.id ?? `${p.key}\n${p.label}`;

export function partsHash(parts: RiskyPart[]): string {
  const ids = parts.map(partId).sort();
  return createHash("sha256").update(ids.join("\n\n")).digest("hex");
}

const isPart = (v: unknown): v is RiskyPart =>
  !!v &&
  typeof v === "object" &&
  KINDS.has((v as RiskyPart).kind) &&
  typeof (v as RiskyPart).key === "string" &&
  typeof (v as RiskyPart).label === "string" &&
  ((v as RiskyPart).id === undefined || typeof (v as RiskyPart).id === "string");

const isRoot = (dir: string) => path.parse(dir).root.toLowerCase() === dir;

export class TrustStore {
  private data: Record<string, Entry> = {};
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** Reads the file. Missing means empty; a corrupt file is renamed to `.bad` and treated as empty. */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.data = {};
        return;
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      await fs.rename(this.file, this.file + ".bad").catch(() => {});
      this.data = {};
      return;
    }
    const data: Record<string, Entry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as Partial<Entry> | null;
      if (!v || typeof v.hash !== "string" || !Array.isArray(v.parts)) continue;
      data[key.toLowerCase()] = { hash: v.hash, parts: v.parts.filter(isPart) };
    }
    this.data = data;
  }

  /** The parts that are new or different since the folder was trusted (all of them if it never was). */
  changedSince(folder: string, parts: RiskyPart[]): RiskyPart[] {
    const entry = this.data[folderKey(folder)];
    if (!entry) return [...parts];
    const known = new Set(entry.parts.map(partId));
    return parts.filter((p) => !known.has(partId(p)));
  }

  /** The user chose Trust for this folder at some point (it has a record). */
  has(folder: string): boolean {
    return folderKey(folder) in this.data;
  }

  /**
   * The user has answered the first-visit question for this folder or a folder above it. A record
   * for the user folder or a drive root covers only itself: trusting C:\ or the home folder must
   * not silently trust every project under it.
   */
  knows(folder: string, home: string = os.homedir()): boolean {
    const key = folderKey(folder);
    const homeKey = folderKey(home);
    let dir = key;
    for (;;) {
      const entry = dir in this.data;
      if (entry && (dir === key || (dir !== homeKey && !isRoot(dir)))) return true;
      const up = path.dirname(dir);
      if (up === dir) return false;
      dir = up;
    }
  }

  status(folder: string, parts: RiskyPart[]): TrustStatus {
    if (parts.length === 0) return "trusted";
    const entry = this.data[folderKey(folder)];
    if (!entry) return "untrusted";
    if (entry.hash === partsHash(parts)) return "trusted";
    // Only parts taken away since: nothing new can run.
    return this.changedSince(folder, parts).length === 0 ? "trusted" : "changed";
  }

  /**
   * Records the folder's parts. The file is read again first and merged, so folders another
   * zeechat trusted meanwhile are kept.
   */
  async trust(folder: string, parts: RiskyPart[]): Promise<void> {
    const key = folderKey(folder);
    const entry: Entry = { hash: partsHash(parts), parts: parts.map(({ kind, label, key: k, id }) => (id ? { kind, label, key: k, id } : { kind, label, key: k })) };
    this.data[key] = entry;
    const run = this.writing.then(async () => {
      await this.load();
      this.data = { ...this.data, [key]: entry };
      await writeFileAtomic(this.file, JSON.stringify(this.data, null, 2) + "\n");
    });
    this.writing = run.catch(() => {});
    await run;
  }
}
