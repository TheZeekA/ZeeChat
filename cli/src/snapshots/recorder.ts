// Undo snapshots: before the agent changes a file for the first time in a turn, the file's original
// bytes are copied into `<data dir>\cli\snapshots\<folder hash>\<session id>\<turn id>\<n>.bin`, and
// an `index.json` beside the turn folders lists what each turn touched. Task 6 (undo/redo) reads
// this index. Recording never fails or blocks a write: any error goes to `onError`, once.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../config/state";
import { snapshotDir } from "../sessions/store";

export interface SnapshotRecorder {
  /** Called just before `abs` is written. */
  before(abs: string): Promise<void>;
  /** Called just after `abs` was written. */
  after(abs: string): Promise<void>;
  /** A shell command that is about to run (its file changes can't be undone, only listed). */
  command(cmd: string): void;
}

export interface FileRecord {
  path: string;
  /** "absent" when the file did not exist before the turn, else the blob file name. */
  original: "absent" | string;
  originalHash?: string;
  /** Blob with the file as the turn left it (absent when the file is gone). */
  after?: string;
  /** sha256 of the file after the turn's last write ("" when it was not read back). */
  afterHash: string;
  /**
   * True only when the file was read back after the turn's write and did not exist. An afterHash
   * of "" without it means the state after the turn is unknown (recording failed), so redo never
   * deletes the file on its strength.
   */
  afterMissing?: true;
}

export interface TurnRecord {
  turnId: string;
  files: FileRecord[];
  commands: string[];
}

export const DEFAULT_CAP_BYTES = 500 * 1024 * 1024;

export interface SnapshotsOptions {
  dataDir: string;
  folder: string;
  sessionId: string;
  capBytes?: number;
  /** Called once with the first recording error; later errors are dropped. */
  onError?: (e: unknown) => void;
  /** Applied to shell commands before they are stored (secrets must not reach the index). */
  mask?: (text: string) => string;
}

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const BLOB = /^\d+\.bin$/;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const keyOf = (abs: string) => path.resolve(abs).toLowerCase();

export class Snapshots implements SnapshotRecorder {
  private readonly dir: string;
  private readonly cap: number;
  private records: TurnRecord[] = [];
  private current: TurnRecord | undefined;
  /** The turn begun but not yet recorded into. */
  private pending: string | undefined;
  private nextBlob = 0;
  private reported = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: SnapshotsOptions) {
    this.dir = snapshotDir(opts.dataDir, opts.folder, opts.sessionId);
    this.cap = opts.capBytes ?? DEFAULT_CAP_BYTES;
    // A resumed session keeps its earlier turns undoable.
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, "index.json"), "utf8")) as { turns?: unknown };
      if (Array.isArray(parsed.turns)) {
        this.records = parsed.turns.filter(
          (t): t is TurnRecord => !!t && typeof t.turnId === "string" && SAFE_ID.test(t.turnId) && Array.isArray(t.files) && Array.isArray(t.commands),
        );
      }
    } catch {
      // No index yet, or an unreadable one: start empty.
    }
  }

  /** Starts a turn; later recordings belong to it. A turn that changes nothing leaves no record. */
  beginTurn(turnId: string): void {
    if (!SAFE_ID.test(turnId)) {
      this.current = undefined;
      this.fail(new Error(`unsafe turn id ${turnId}`));
      return;
    }
    this.current = this.records.find((t) => t.turnId === turnId);
    // A turn id seen again (resume) must not reuse blob names: that would overwrite originals.
    this.nextBlob = 1 + Math.max(-1, ...(this.current?.files ?? []).flatMap((f) => [f.original, f.after ?? ""]).map((n) => (BLOB.test(n) ? parseInt(n, 10) : -1)));
    this.pending = turnId;
  }

  /** The turns that changed files or ran commands, oldest first. */
  turns(): TurnRecord[] {
    return this.records.map((t) => ({ ...t, files: t.files.map((f) => ({ ...f })), commands: [...t.commands] }));
  }

  index(turnId: string): TurnRecord | undefined {
    return this.turns().find((t) => t.turnId === turnId);
  }

  /** Absolute path of a blob of `turnId` (undefined when either name is unsafe). */
  blobPath(turnId: string, blob: string): string | undefined {
    return SAFE_ID.test(turnId) && BLOB.test(blob) ? path.join(this.dir, turnId, blob) : undefined;
  }

  before(abs: string): Promise<void> {
    return this.enqueue(async () => {
      const turn = this.turnRecord();
      if (!turn) return;
      const p = path.resolve(abs);
      if (turn.files.some((f) => keyOf(f.path) === keyOf(p))) return;
      let bytes: Buffer | undefined;
      try {
        bytes = await fsp.readFile(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const rec: FileRecord = { path: p, original: "absent", afterHash: "" };
      if (bytes) {
        rec.original = await this.putBlob(turn.turnId, bytes);
        rec.originalHash = sha256(bytes);
      }
      turn.files.push(rec);
      await this.saveIndex();
    });
  }

  after(abs: string): Promise<void> {
    return this.enqueue(async () => {
      const turn = this.current && this.records.find((t) => t.turnId === this.current!.turnId);
      const p = path.resolve(abs);
      const rec = turn?.files.find((f) => keyOf(f.path) === keyOf(p));
      if (!turn || !rec) return;
      let bytes: Buffer | undefined;
      try {
        bytes = await fsp.readFile(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const old = rec.after;
      if (bytes) {
        rec.after = await this.putBlob(turn.turnId, bytes);
        rec.afterHash = sha256(bytes);
        delete rec.afterMissing;
      } else {
        delete rec.after;
        rec.afterHash = "";
        rec.afterMissing = true;
      }
      await this.saveIndex();
      // Only the latest "after" is needed; the superseded blob would just take room.
      if (old && old !== rec.after && old !== rec.original) await fsp.rm(path.join(this.dir, turn.turnId, old), { force: true });
    });
  }

  command(cmd: string): void {
    try {
      const turn = this.turnRecord();
      if (!turn) return;
      turn.commands.push(this.opts.mask ? this.opts.mask(cmd) : cmd);
      void this.enqueue(() => this.saveIndex());
    } catch (e) {
      this.fail(e);
    }
  }

  /**
   * Deletes the oldest other sessions' snapshot folders until the project's snapshots fit the cap.
   * Never touches the session `keep`. Returns the bytes freed.
   */
  async prune(keep: string): Promise<number> {
    try {
      const root = path.dirname(this.dir);
      const entries = await fsp.readdir(root, { withFileTypes: true });
      const sessions: { name: string; size: number; mtime: number }[] = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(root, e.name);
        sessions.push({ name: e.name, size: await folderSize(full), mtime: (await fsp.stat(full)).mtimeMs });
      }
      let total = sessions.reduce((n, s) => n + s.size, 0);
      let freed = 0;
      for (const s of sessions.filter((x) => x.name !== keep).sort((a, b) => a.mtime - b.mtime)) {
        if (total <= this.cap) break;
        await fsp.rm(path.join(root, s.name), { recursive: true, force: true });
        total -= s.size;
        freed += s.size;
      }
      return freed;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.fail(e);
      return 0;
    }
  }

  /** Waits for index writes in flight (a command is recorded without waiting). */
  flush(): Promise<void> {
    return this.chain.then(() => {});
  }

  /** The current turn's record, created when the turn first records something. */
  private turnRecord(): TurnRecord | undefined {
    if (this.current) return this.current;
    if (!this.pending) return undefined;
    this.current = { turnId: this.pending, files: [], commands: [] };
    this.records.push(this.current);
    return this.current;
  }

  private async putBlob(turnId: string, bytes: Buffer): Promise<string> {
    const name = `${this.nextBlob++}.bin`;
    // The bytes are the user's file as is (not masked).
    await writeFileAtomic(path.join(this.dir, turnId, name), bytes);
    return name;
  }

  private saveIndex(): Promise<void> {
    return writeFileAtomic(path.join(this.dir, "index.json"), JSON.stringify({ version: 1, turns: this.records }, null, 2) + "\n");
  }

  /** One at a time, in order; a failure is reported once and never rejects. */
  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.chain.then(job).catch((e) => this.fail(e));
    this.chain = run;
    return run;
  }

  private fail(e: unknown): void {
    if (this.reported) return;
    this.reported = true;
    try {
      this.opts.onError?.(e);
    } catch {
      // The callback must not break a write either.
    }
  }
}

async function folderSize(dir: string): Promise<number> {
  let n = 0;
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) n += await folderSize(full);
    else if (e.isFile()) n += (await fsp.stat(full)).size;
  }
  return n;
}
