// Installing, updating and removing skills from GitHub (spec calls 5, 8, 11, 13; plan Task 8).
//
// A skill is one folder of a repository, pinned to a commit. The folder's files are listed from the
// git tree of that commit and each one is read from raw.githubusercontent.com at that commit; no
// archive is unpacked. Everything is checked before anything is written:
// - at most 200 files and 5 MB in all (from the tree's sizes first, then on the bytes received);
// - only plain files (modes 100644/100755): a symlink or submodule refuses the whole install;
// - every path is a plain relative Windows path (no `..`, no absolute/drive/UNC, no `:` or `\`, no
//   invalid or invisible characters, no trailing dot/space, no reserved names, no 8.3 aliases), and
//   no two paths collide when case is ignored;
// - each file's bytes match the tree's blob hash;
// - `SKILL.md` sits at the folder's root with front matter naming the skill.
// Files go into `<skills>\.staging-…` (same volume) and the folder is renamed into place in one
// step; any failure removes the staging folder, so a skill is either fully there or not at all.
// Nothing downloaded is ever run.
//
// `<data dir>\cli\skills.json` records each install: source, folder, commit, badge, licence, link,
// time and a sha256 per file (so an update can tell the user's own edits apart). It is written
// atomically; a file that can't be read is treated as empty and, before it would be replaced, kept
// as `skills.json.bad` with a warning.
//
// Working folders in the skills folder start with a dot (`.staging-`, `.old-`, `.removing-`), which
// the loader skips; leftovers from a crash are cleaned (or, for `.old-`, put back) on the next change.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { GitHubClient, type GitHubTransport } from "./github";
import { OWNER, REPO, safeSegment, type IndexEntry, type SkillBadge } from "./index";
import { cleanText, NAME_MAX, parseFrontMatter, SAFE_NAME, SKILL_FILE_MAX } from "./load";

export const SKILL_MAX_BYTES = 5 * 1024 * 1024;
export const SKILL_MAX_FILES = 200;
export const SEGMENT_MAX = 255;
export const REL_PATH_MAX = 400;
export const RECORD_VERSION = 1;
export const DOWNLOAD_CONCURRENCY = 4;
/** Ref candidates tried for a link whose ref may contain `/`. */
export const MAX_REF_TRIES = 3;
const TREE_MAX_BYTES = 16 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024 * 1024;
const LICENCE_MAX = 80;
/** A working folder left this long is from a crash (not another ZeeChat mid-install). */
const STALE_MS = 60 * 60 * 1000;
/** An `.old-` folder this old with its skill missing is put back. */
const OLD_STALE_MS = 60 * 1000;
/** Local files hashed while planning an update (more are reported as edited). */
const LOCAL_SCAN_MAX = 1000;

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** A refusal or failure with a message meant for the user. */
export class SkillInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillInstallError";
  }
}

/** skills.json couldn't be written (the file is as it was). */
class RecordSaveError extends SkillInstallError {
  constructor(readonly code: string) {
    super(`skills.json couldn't be saved (${code}); nothing was changed.`);
  }
}

const errCode = (e: unknown) => (e instanceof RecordSaveError ? e.code : ((e as NodeJS.ErrnoException)?.code ?? "error"));

/** What to install: one folder of a repository at one commit. */
export interface InstallTarget {
  owner: string;
  repo: string;
  /** The folder in the repository ("" = the root). */
  path: string;
  /** 40 (or 64) hex. */
  commit: string;
  /** The name the skill is installed under (the folder's own name, or the repo name for a root skill). */
  folder: string;
  badge: SkillBadge;
  licence?: string;
  /** The folder on github.com at the commit. */
  url: string;
  /** A branch or tag the link named (updates follow it); absent: the default branch. */
  ref?: string;
}

export interface InstalledRecord {
  /** `owner/repo`. */
  source: string;
  path: string;
  commit: string;
  badge: SkillBadge;
  licence?: string;
  url: string;
  ref?: string;
  /** ISO time. */
  installedAt: string;
  /** Path relative to the skill folder (`/`-separated) → sha256 hex. */
  files: Record<string, string>;
}

export interface TreeFile {
  /** Relative to the skill folder, `/`-separated. */
  path: string;
  /** The git blob hash from the tree. */
  sha: string;
  size: number;
}

export interface InstallProgress {
  phase: "resolving" | "listing" | "downloading" | "saving";
  done: number;
  total: number;
}

export interface LocalChange {
  path: string;
  /** edited: changed locally — will be replaced; deleted: missing locally; added: not from the source — will be removed. */
  change: "edited" | "deleted" | "added";
}

export interface UpdatePlan {
  name: string;
  fromCommit: string;
  target: InstallTarget;
  files: TreeFile[];
  added: string[];
  removed: string[];
  changed: string[];
  local: LocalChange[];
  /** Same commit, nothing to change. */
  upToDate: boolean;
}

export interface SkillPreview {
  target: InstallTarget;
  /** SKILL.md as sent (untrusted: clean it before drawing). */
  skillMd: string;
  /** The checked files, SKILL.md first. */
  files: TreeFile[];
  totalBytes: number;
}

export interface InstallResult {
  name: string;
  record: InstalledRecord;
  warnings: string[];
}

export interface SkillInstallerOptions {
  dataDir: string;
  /** Settings `skills.github_token` (already resolved). */
  token?: string;
  transport?: GitHubTransport;
  now?: () => number;
  /** Test seam: every rename (folders and the record file). */
  rename?: (from: string, to: string) => Promise<void>;
}

export const skillsRecordPath = (dataDir: string) => path.join(dataDir, "cli", "skills.json");

// ---- checks ----

const RESERVED = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(\s*\..*)?$/i;

/** Why a path inside a skill folder can't be written, or undefined when it can. */
export function relPathProblem(rel: string): string | undefined {
  if (rel === "") return "an empty path";
  if (rel.length > REL_PATH_MAX) return "a path that is too long";
  if (rel.startsWith("/") || rel.startsWith("\\")) return "an absolute path";
  if (rel.includes("\\")) return "a path with a backslash";
  if (rel.includes(":")) return "a path with a drive letter or ':'";
  for (const seg of rel.split("/")) {
    if (seg === "..") return "a path with '..'";
    if (seg.length > SEGMENT_MAX) return "a name longer than 255 characters";
    if (!safeSegment(seg) || RESERVED.test(seg)) return "a name Windows can't use safely";
    if (/~[0-9]/.test(seg)) return "a name that looks like a Windows short name";
  }
  return undefined;
}

/** Why `name` can't be a skill folder name, or undefined. */
export function skillNameProblem(name: string): string | undefined {
  if (!SAFE_NAME.test(name) || name.length > NAME_MAX) return `the name must be letters, digits, ".", "_" or "-", at most ${NAME_MAX} characters`;
  if (!safeSegment(name) || RESERVED.test(name)) return "the name is reserved on Windows";
  return undefined;
}

const shown = (p: string) => JSON.stringify(cleanText(p, 120));

/**
 * The files of a skill folder from git tree entries (paths relative to the folder). Refuses (throws
 * SkillInstallError) on anything unsafe: the install is all or nothing.
 */
export function checkTree(entries: readonly unknown[]): TreeFile[] {
  const files: TreeFile[] = [];
  let total = 0;
  const seen = new Set<string>();
  const dirs = new Set<string>();
  const fold = (p: string) => p.toLowerCase().toUpperCase().toLowerCase();
  for (const t of entries) {
    if (typeof t !== "object" || t === null) throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
    const { path: p, type, mode, sha, size } = t as Record<string, unknown>;
    if (typeof p !== "string" || typeof type !== "string") throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
    if (type === "tree") continue;
    if (type === "commit" || mode === "160000") throw new SkillInstallError(`Refused: the skill contains a submodule (${shown(p)}).`);
    if (mode === "120000") throw new SkillInstallError(`Refused: the skill contains a symbolic link (${shown(p)}).`);
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new SkillInstallError(`Refused: the skill contains something that isn't a plain file (${shown(p)}).`);
    if (typeof sha !== "string" || !SHA.test(sha) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
    const problem = relPathProblem(p);
    if (problem) throw new SkillInstallError(`Refused: the skill contains ${problem} (${shown(p)}).`);
    if (files.length >= SKILL_MAX_FILES) throw new SkillInstallError(`Refused: the skill has more than ${SKILL_MAX_FILES} files.`);
    if (size > SKILL_MAX_BYTES) throw new SkillInstallError(`Refused: ${shown(p)} is larger than 5 MB.`);
    total += size;
    if (total > SKILL_MAX_BYTES) throw new SkillInstallError("Refused: the skill is larger than 5 MB in all.");
    const key = fold(p);
    if (seen.has(key) || dirs.has(key)) throw new SkillInstallError(`Refused: two files differ only in upper/lower case (${shown(p)}).`);
    seen.add(key);
    const segs = key.split("/");
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join("/");
      if (seen.has(d)) throw new SkillInstallError(`Refused: a file and a folder have the same name (${shown(d)}).`);
      dirs.add(d);
    }
    files.push({ path: p, sha, size });
  }
  if (!files.some((f) => f.path === "SKILL.md")) throw new SkillInstallError("Refused: the folder has no SKILL.md at its root.");
  const skillMd = files.find((f) => f.path === "SKILL.md")!;
  if (skillMd.size > SKILL_FILE_MAX) throw new SkillInstallError(`Refused: SKILL.md is larger than ${SKILL_FILE_MAX / 1024} KB.`);
  return files.sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
}

/** The git blob hash of `body` (sha1, or sha256 for a sha256 repository). */
export function gitBlobSha(body: Uint8Array, algo: "sha1" | "sha256" = "sha1"): string {
  return createHash(algo).update(`blob ${body.length}\0`).update(body).digest("hex");
}

const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

/** The front matter's name and licence from SKILL.md, or a refusal. */
function checkSkillMd(body: Uint8Array): { licence?: string } {
  const fm = parseFrontMatter(new TextDecoder().decode(body));
  if (!fm || !cleanText(fm.name ?? "", NAME_MAX)) throw new SkillInstallError("Refused: SKILL.md has no front matter with a name.");
  const lic = cleanText(fm.license ?? fm.licence ?? "", LICENCE_MAX);
  return lic ? { licence: lic } : {};
}

// ---- links ----

export interface ParsedLink {
  owner: string;
  repo: string;
  /** Segments after `tree/` or `blob/` (without a final `SKILL.md`); empty with no ref. */
  rest: string[];
  /** The link named no ref (`https://github.com/o/r`). */
  noRef: boolean;
}

/**
 * A GitHub link to a skill folder: `https://github.com/<o>/<r>/tree/<ref>/<path>`,
 * `…/blob/<ref>/<path>/SKILL.md`, or `https://github.com/<o>/<r>` (a skill at the root of the
 * default branch). Strictly checked; a reason when it isn't one.
 */
export function parseSkillLink(link: string): ParsedLink | { error: string } {
  const bad = { error: "Write a GitHub link like https://github.com/owner/repo/tree/main/skills/name" };
  if (typeof link !== "string" || link.length > 1000 || /[\s\p{Cc}\p{Cf}]/u.test(link.trim())) return bad;
  // The URL parser would quietly resolve "." / ".." (also as %2E): refuse them instead.
  if (/%2e/i.test(link) || link.trim().split(/[?#]/)[0].split("/").some((s) => s === "." || s === "..")) return bad;
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return bad;
  }
  if (u.protocol !== "https:" || (u.hostname !== "github.com" && u.hostname !== "www.github.com") || u.port || u.username || u.password) return bad;
  const raw = u.pathname.replace(/\/+$/, "").split("/").slice(1);
  let segs: string[];
  try {
    segs = raw.map((s) => decodeURIComponent(s));
  } catch {
    return bad;
  }
  if (segs.some((s) => s === "" || s.includes("/") || s.includes("\\"))) return bad;
  const [owner, repo, kind, ...rest] = segs;
  if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") return { error: "That link doesn't name a GitHub owner and repository." };
  const repoName = repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  if (kind === undefined) return { owner, repo: repoName, rest: [], noRef: true };
  if (kind !== "tree" && kind !== "blob") return bad;
  if (kind === "blob") {
    if (rest[rest.length - 1] !== "SKILL.md") return { error: "Link to the skill's folder, or to its SKILL.md." };
    rest.pop();
  }
  if (rest.length === 0) return bad;
  if (rest.length > 40) return bad;
  for (const s of rest) if (s === "." || s === ".." || s.length > 255) return bad;
  return { owner, repo: repoName, rest, noRef: false };
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const folderUrl = (owner: string, repo: string, commit: string, dir: string) => `https://github.com/${owner}/${repo}/tree/${commit}${dir ? `/${encodePath(dir)}` : ""}`;

// ---- the record ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

interface RecordState {
  /** The raw `skills` object (entries kept as they are, even ones ZeeChat can't read). */
  raw: Obj;
  skills: Record<string, InstalledRecord>;
  /** The file isn't JSON (or not a JSON object): kept as .bad before it is replaced. */
  corrupt?: string;
  /** The file can't be read, is too large or is of another version: changes are refused (it is never replaced). */
  blocked?: string;
}

/** A branch or tag name ZeeChat accepts: plain characters, no empty, `.` or `..` part. */
export function validRef(ref: unknown): ref is string {
  return typeof ref === "string" && /^[A-Za-z0-9._/-]{1,255}$/.test(ref) && ref.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** An object without a prototype (so names like `constructor` or `__proto__` are plain keys). */
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

function recordFrom(v: unknown): InstalledRecord | undefined {
  if (!isObj(v)) return undefined;
  const { source, path: p, commit, badge, licence, url, ref, installedAt, files } = v;
  if (typeof source !== "string" || typeof p !== "string" || typeof commit !== "string" || typeof url !== "string" || typeof installedAt !== "string" || !isObj(files)) return undefined;
  const [owner, repo, ...more] = source.split("/");
  if (more.length || !owner || !repo || !OWNER.test(owner) || !REPO.test(repo)) return undefined;
  if (p !== "" && relPathProblem(p)) return undefined;
  if (!SHA.test(commit) || (badge !== "official" && badge !== "community") || !url.startsWith("https://github.com/")) return undefined;
  // A ref that isn't valid makes the entry unreadable (an update must not quietly follow another branch).
  if (ref !== undefined && !validRef(ref)) return undefined;
  const out = dict<string>();
  for (const [k, h] of Object.entries(files)) {
    if (relPathProblem(k) || typeof h !== "string" || !SHA256.test(h)) return undefined;
    out[k] = h;
  }
  return {
    source,
    path: p,
    commit,
    badge,
    ...(typeof licence === "string" && licence ? { licence: cleanText(licence, LICENCE_MAX) } : {}),
    url,
    ...(validRef(ref) ? { ref } : {}),
    installedAt,
    files: out,
  };
}

function readRecordFile(file: string): RecordState {
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { raw: {}, skills: dict(), blocked: "is not a file" };
    if (st.size > RECORD_MAX_BYTES) return { raw: {}, skills: dict(), blocked: "is too large" };
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { raw: {}, skills: dict() };
    return { raw: {}, skills: dict(), blocked: `can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { raw: {}, skills: dict(), corrupt: "it isn't valid JSON" };
  }
  if (!isObj(data)) return { raw: {}, skills: dict(), corrupt: "it isn't a JSON object" };
  if (data.version !== RECORD_VERSION || !isObj(data.skills)) return { raw: {}, skills: dict(), blocked: "isn't a version 1 skills record (made by a newer ZeeChat?)" };
  const skills = dict<InstalledRecord>();
  for (const [name, v] of Object.entries(data.skills)) {
    if (skillNameProblem(name)) continue;
    const r = recordFrom(v);
    if (r) skills[name.toLowerCase()] = r;
  }
  return { raw: data.skills, skills };
}

// ---- the installer ----

/**
 * Installs, updates and removes the user's skills (`<data dir>\cli\skills\<name>`). Operations run
 * one at a time. Errors are `SkillInstallError` (refusals and failures, messages for the user) or
 * `GitHubRateLimitError`/`GitHubAuthError` from the GitHub client; after any error nothing is
 * installed or changed and no working folder is left.
 */
export class SkillInstaller {
  readonly skillsDir: string;
  readonly recordFile: string;
  private readonly gh: GitHubClient;
  private readonly now: () => number;
  private readonly renameFn: (from: string, to: string) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: SkillInstallerOptions) {
    this.skillsDir = path.join(opts.dataDir, "cli", "skills");
    this.recordFile = skillsRecordPath(opts.dataDir);
    this.now = opts.now ?? Date.now;
    this.gh = new GitHubClient({ ...(opts.transport ? { transport: opts.transport } : {}), ...(opts.token ? { token: opts.token } : {}), now: this.now });
    this.renameFn = opts.rename ?? ((a, b) => fsp.rename(a, b));
  }

  /** The recorded installs by name (lower-case keys). An unreadable record reads as empty. */
  installed(): Record<string, InstalledRecord> {
    return readRecordFile(this.recordFile).skills;
  }

  /** Why skills.json can't be read, when it can't (it is kept as .bad on the next change). */
  recordProblem(): string | undefined {
    const s = readRecordFile(this.recordFile);
    return s.corrupt ?? (s.blocked ? `skills.json ${s.blocked}` : undefined);
  }

  /** Refuses a change while skills.json can't be read safely (never replaced: it may be valid). */
  private assertWritable(): void {
    const s = readRecordFile(this.recordFile);
    if (s.blocked) throw new SkillInstallError(`skills.json ${s.blocked}; nothing was changed. Fix or move the file, then try again.`);
  }

  /** Resolves a GitHub link to a pinned install target (one to three API calls). */
  resolveLink(link: string): Promise<InstallTarget> {
    return this.resolveLinkNow(link);
  }

  /**
   * What `/skills` shows before an install: the folder's checked file list (the same checks as an
   * install, so a skill that would be refused says why here), its total size, and SKILL.md's text
   * read at the pinned commit (at most 256 KB, matched against the tree's hash). Nothing is written.
   */
  preview(from: IndexEntry | InstallTarget): Promise<SkillPreview> {
    return this.previewNow(from);
  }

  private async previewNow(from: IndexEntry | InstallTarget): Promise<SkillPreview> {
    const target = "source" in from ? this.targetFromEntry(from) : checkTarget(from);
    const files = await this.list(target, () => {});
    const skillMd = files[0];
    const url = `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${target.commit}/${encodePath(target.path ? `${target.path}/SKILL.md` : "SKILL.md")}`;
    const r = await this.gh.get(url, { maxBytes: Math.min(SKILL_FILE_MAX, skillMd.size) + 1, accept: "text/plain" });
    if (r.status !== 200) throw new SkillInstallError(`GitHub answered ${r.status} for SKILL.md.`);
    if (r.truncated) {
      throw new SkillInstallError(
        skillMd.size >= SKILL_FILE_MAX ? `SKILL.md is larger than ${SKILL_FILE_MAX / 1024} KB, so it isn't shown or installed.` : "SKILL.md is larger than GitHub's file list said.",
      );
    }
    if (r.body.length !== skillMd.size || gitBlobSha(r.body, skillMd.sha.length === 64 ? "sha256" : "sha1") !== skillMd.sha) {
      throw new SkillInstallError("SKILL.md didn't match GitHub's file list.");
    }
    return { target, skillMd: new TextDecoder().decode(r.body), files, totalBytes: files.reduce((n, f) => n + f.size, 0) };
  }

  /** Installs a skill from an index entry, a resolved target or a GitHub link. */
  install(from: IndexEntry | InstallTarget | string, onProgress?: (p: InstallProgress) => void): Promise<InstallResult> {
    return this.serial(() => this.installNow(from, safeProgress(onProgress)));
  }

  /** What an update would change (nothing is written). */
  planUpdate(name: string, onProgress?: (p: InstallProgress) => void): Promise<UpdatePlan> {
    return this.serial(() => this.planNow(name, safeProgress(onProgress)));
  }

  /** Applies a plan from `planUpdate`: the folder is replaced in one step, or left as it was. */
  applyUpdate(plan: UpdatePlan, onProgress?: (p: InstallProgress) => void): Promise<InstallResult> {
    return this.serial(() => this.applyNow(plan, safeProgress(onProgress)));
  }

  /** Removes a user skill's folder and its record. */
  remove(name: string): Promise<{ warnings: string[] }> {
    return this.serial(() => this.removeNow(name));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // ---- resolving ----

  private targetFromEntry(e: IndexEntry): InstallTarget {
    const [owner, repo, ...more] = String(e.source).split("/");
    if (more.length || !owner || !repo || !OWNER.test(owner) || !REPO.test(repo)) throw new SkillInstallError("That skill's source isn't a GitHub repository.");
    if (typeof e.commit !== "string" || !SHA.test(e.commit)) throw new SkillInstallError("That skill's commit isn't valid.");
    if (typeof e.path !== "string" || (e.path !== "" && relPathProblem(e.path))) throw new SkillInstallError("That skill's folder isn't a safe path.");
    const folder = e.path ? e.path.slice(e.path.lastIndexOf("/") + 1) : repo;
    if (e.folder !== folder) throw new SkillInstallError("That skill's folder name doesn't match its path.");
    return {
      owner,
      repo,
      path: e.path,
      commit: e.commit,
      folder,
      badge: badgeOf(owner, repo),
      ...(e.licence ? { licence: cleanText(e.licence, LICENCE_MAX) } : {}),
      url: folderUrl(owner, repo, e.commit, e.path),
    };
  }

  private async resolveLinkNow(link: string): Promise<InstallTarget> {
    const p = parseSkillLink(link);
    if ("error" in p) throw new SkillInstallError(p.error);
    const { owner, repo } = p;
    const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const make = (commit: string, dir: string, ref?: string): InstallTarget => {
      if (dir !== "" && relPathProblem(dir)) throw new SkillInstallError("That link's folder isn't a safe path.");
      const folder = dir ? dir.slice(dir.lastIndexOf("/") + 1) : repo;
      return { owner, repo, path: dir, commit, folder, badge: badgeOf(owner, repo), url: folderUrl(owner, repo, commit, dir), ...(ref ? { ref } : {}) };
    };
    if (p.noRef) {
      const branch = await this.defaultBranch(api);
      return make(await this.commitOf(api, branch, true), "");
    }
    // A full commit sha needs no lookup, except for the official badge: GitHub serves any commit of
    // the fork network under the parent's path (and refs such as pull/123/head or a short sha), so
    // a link to anthropics/skills is official only when its commit is on the default branch.
    const checked = async (t: InstallTarget, ref?: string): Promise<InstallTarget> =>
      t.badge === "official" && !(await this.onDefaultBranch(api, t.commit, ref)) ? { ...t, badge: "community" } : t;
    if (SHA.test(p.rest[0])) return checked(make(p.rest[0], p.rest.slice(1).join("/")));
    // The ref may itself contain "/": try the shortest split first (git can't hold both a branch
    // "a" and "a/b", so one-segment refs, by far the most common, resolve in one call).
    const tries = Math.min(MAX_REF_TRIES, p.rest.length);
    for (let k = 1; k <= tries; k++) {
      const ref = p.rest.slice(0, k).join("/");
      if (!validRef(ref)) throw new SkillInstallError("That link's branch or tag name isn't one ZeeChat accepts.");
      const commit = await this.commitOf(api, ref, false);
      if (commit) return checked(make(commit, p.rest.slice(k).join("/"), ref), ref);
    }
    throw new SkillInstallError(`No branch or tag of ${owner}/${repo} matches that link.`);
  }

  private async getJson(url: string, maxBytes: number, what: string): Promise<unknown> {
    const r = await this.gh.get(url, { maxBytes });
    if (r.status === 404) throw new SkillInstallError(`GitHub couldn't find ${what} (is the repository public?).`);
    if (r.status !== 200) throw new SkillInstallError(`GitHub answered ${r.status} for ${what}.`);
    if (r.truncated) throw new SkillInstallError(`Refused: ${what} is too large.`);
    try {
      return JSON.parse(new TextDecoder().decode(r.body));
    } catch {
      throw new SkillInstallError(`GitHub sent ${what} that ZeeChat can't read.`);
    }
  }

  /**
   * Whether `commit` is the repository's default branch or behind it (GitHub's compare of
   * `<default>...<commit>` says "identical" or "behind"). Anything else, or any error: false.
   * `ref`: the ref the commit was resolved from; exactly the default branch's name needs no compare.
   */
  private async onDefaultBranch(api: string, commit: string, ref?: string): Promise<boolean> {
    try {
      const branch = await this.defaultBranch(api);
      if (ref !== undefined && ref === branch) return true;
      const cmp = await this.getJson(`${api}/compare/${encodePath(branch)}...${commit}?per_page=1`, 1024 * 1024, "the comparison");
      return isObj(cmp) && (cmp.status === "identical" || cmp.status === "behind");
    } catch {
      return false;
    }
  }

  private async defaultBranch(api: string): Promise<string> {
    const repo = await this.getJson(api, 1024 * 1024, "the repository");
    if (!isObj(repo) || !validRef(repo.default_branch)) throw new SkillInstallError("GitHub sent a repository ZeeChat can't read.");
    return repo.default_branch;
  }

  /** The commit a ref points at; undefined (when not `required`) if there is no such ref. */
  private async commitOf(api: string, ref: string, required: true): Promise<string>;
  private async commitOf(api: string, ref: string, required: false): Promise<string | undefined>;
  private async commitOf(api: string, ref: string, required: boolean): Promise<string | undefined> {
    const c = await this.gh.get(`${api}/commits/${encodePath(ref)}`, { maxBytes: 200, accept: "application/vnd.github.sha" });
    if (!required && (c.status === 404 || c.status === 422)) return undefined;
    if (c.status !== 200) throw new SkillInstallError(`GitHub answered ${c.status} for the latest commit.`);
    const commit = new TextDecoder().decode(c.body).trim();
    if (!SHA.test(commit)) throw new SkillInstallError("GitHub sent a commit ZeeChat can't read.");
    return commit;
  }

  // ---- listing ----

  /** The checked files of the target's folder at its commit. */
  private async list(target: InstallTarget, progress: (p: InstallProgress) => void): Promise<TreeFile[]> {
    progress({ phase: "listing", done: 0, total: 0 });
    const api = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
    const tree = await this.getJson(`${api}/git/trees/${target.commit}?recursive=1`, TREE_MAX_BYTES, "the repository's file list");
    if (!isObj(tree) || !Array.isArray(tree.tree)) throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
    let entries: unknown[];
    if (tree.truncated === true) {
      // The whole repository is too large to list at once: walk down to the skill's folder.
      entries = await this.listFolder(api, target);
    } else {
      const prefix = target.path ? `${target.path}/` : "";
      entries = [];
      for (const t of tree.tree) {
        if (!isObj(t) || typeof t.path !== "string" || !t.path.startsWith(prefix)) continue;
        entries.push({ ...t, path: t.path.slice(prefix.length) });
      }
    }
    if (entries.length === 0) throw new SkillInstallError(`${target.owner}/${target.repo} has no folder ${shown(target.path || "/")} at that commit.`);
    return checkTree(entries);
  }

  private async listFolder(api: string, target: InstallTarget): Promise<unknown[]> {
    let sha = target.commit;
    for (const seg of target.path ? target.path.split("/") : []) {
      const t = await this.getJson(`${api}/git/trees/${sha}`, TREE_MAX_BYTES, "the repository's file list");
      if (!isObj(t) || !Array.isArray(t.tree)) throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
      const hit = t.tree.find((e) => isObj(e) && e.path === seg && e.type === "tree");
      if (!isObj(hit) || typeof hit.sha !== "string" || !SHA.test(hit.sha)) throw new SkillInstallError(`${target.owner}/${target.repo} has no folder ${shown(target.path)} at that commit.`);
      sha = hit.sha;
    }
    const t = await this.getJson(`${api}/git/trees/${sha}?recursive=1`, TREE_MAX_BYTES, "the skill's file list");
    if (!isObj(t) || !Array.isArray(t.tree)) throw new SkillInstallError("GitHub sent a file list ZeeChat can't read.");
    if (t.truncated === true) throw new SkillInstallError(`Refused: the skill has more than ${SKILL_MAX_FILES} files.`);
    return t.tree;
  }

  // ---- downloading ----

  /** Downloads `files` into a new staging folder; returns it and the hashes. Removes it on failure. */
  private async stage(target: InstallTarget, files: TreeFile[], progress: (p: InstallProgress) => void): Promise<{ dir: string; hashes: Record<string, string>; licence?: string }> {
    await fsp.mkdir(this.skillsDir, { recursive: true });
    const dir = path.join(this.skillsDir, workName(this.now(), "staging"));
    await fsp.mkdir(dir);
    try {
      const hashes = dict<string>();
      let received = 0;
      let done = 0;
      let licence: string | undefined;
      progress({ phase: "downloading", done, total: files.length });
      const one = async (f: TreeFile) => {
        const room = SKILL_MAX_BYTES - received;
        const url = `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${target.commit}/${encodePath(target.path ? `${target.path}/${f.path}` : f.path)}`;
        // One byte more than expected is enough to tell a file that is larger than the list said.
        const maxBytes = Math.max(0, Math.min(room, f.size + 1));
        const r = await this.gh.get(url, { maxBytes, accept: "application/octet-stream" });
        if (r.status !== 200) throw new SkillInstallError(`GitHub answered ${r.status} for ${shown(f.path)}; nothing was installed.`);
        if (r.truncated) {
          throw new SkillInstallError(
            maxBytes === room ? "Refused: the skill is larger than 5 MB in all; nothing was installed." : `${shown(f.path)} is larger than GitHub's file list said; nothing was installed.`,
          );
        }
        received += r.body.length;
        if (received > SKILL_MAX_BYTES) throw new SkillInstallError("Refused: the skill is larger than 5 MB in all; nothing was installed.");
        if (r.body.length !== f.size || gitBlobSha(r.body, f.sha.length === 64 ? "sha256" : "sha1") !== f.sha) throw new SkillInstallError(`${shown(f.path)} didn't match GitHub's file list; nothing was installed.`);
        if (f.path === "SKILL.md") licence = checkSkillMd(r.body).licence;
        const dest = path.resolve(dir, ...f.path.split("/"));
        if (!dest.startsWith(dir + path.sep)) throw new SkillInstallError(`Refused: ${shown(f.path)} would land outside the skill's folder.`);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, r.body, { flag: "wx" });
        hashes[f.path] = sha256(r.body);
        done++;
        progress({ phase: "downloading", done, total: files.length });
      };
      // SKILL.md first (checked before anything else is fetched), then the rest a few at a time.
      await one(files[0]);
      await pool(files.slice(1), DOWNLOAD_CONCURRENCY, one);
      return { dir, hashes, ...(licence ? { licence } : {}) };
    } catch (e) {
      await rmQuiet(dir);
      throw e;
    }
  }

  // ---- folders ----

  /** The entry in the skills folder whose name matches `name` ignoring case, if any. */
  private existing(name: string): string | undefined {
    let names: string[];
    try {
      names = fs.readdirSync(this.skillsDir);
    } catch {
      return undefined;
    }
    return names.find((n) => n.toLowerCase() === name.toLowerCase());
  }

  /** Cleans working folders left by a crash; an `.old-` folder whose skill is missing is put back. */
  private async recover(warnings: string[]): Promise<void> {
    let names: string[];
    try {
      names = await fsp.readdir(this.skillsDir);
    } catch {
      return;
    }
    const now = this.now();
    // While skills.json can't be read the records are unknown: a backup may be the only good copy,
    // so `.old-` folders are left alone until it can be.
    const recordsUnknown = (() => {
      const s = readRecordFile(this.recordFile);
      return s.corrupt !== undefined || s.blocked !== undefined;
    })();
    for (const n of names) {
      const m = /^\.(staging|old|removing)-([0-9a-z]{1,12})-[0-9a-f]{8}(?:-(.+))?$/.exec(n);
      if (!m) continue;
      const age = now - parseInt(m[2], 36);
      const full = path.join(this.skillsDir, n);
      if (m[1] === "old") {
        if (recordsUnknown) continue;
        if (age < OLD_STALE_MS && age > -STALE_MS) continue;
        const skill = m[3];
        if (!skill || skillNameProblem(skill)) {
          await rmQuiet(full);
          continue;
        }
        const live = this.existing(skill);
        if (live === undefined) {
          // Put back only a complete backup of the recorded version: a removed skill (no record) or
          // a partly deleted backup must never come back to life.
          const rec = this.installed()[skill.toLowerCase()];
          if (!rec || !folderMatches(full, rec.files)) {
            await rmQuiet(full);
            continue;
          }
          try {
            await this.renameFn(full, path.join(this.skillsDir, skill));
            warnings.push(`Restored the skill "${skill}" after an update that didn't finish.`);
          } catch {
            // left for next time
          }
          continue;
        }
        // The skill is there. The backup goes only once the record agrees with the live folder; if
        // instead the record matches the backup (an update whose record couldn't be saved), the
        // backup is put back. Otherwise it is kept (the user may have edited either).
        const rec = this.installed()[skill.toLowerCase()];
        const liveDir = path.join(this.skillsDir, live);
        if (!rec || folderMatches(liveDir, rec.files)) {
          await rmQuiet(full);
        } else if (folderMatches(full, rec.files)) {
          const away = path.join(this.skillsDir, workName(now, "removing", live));
          try {
            await this.renameFn(liveDir, away);
          } catch {
            continue;
          }
          try {
            await this.renameFn(full, liveDir);
            warnings.push(`Restored the previous "${live}": its update couldn't be recorded.`);
            await rmQuiet(away);
          } catch {
            await this.renameFn(away, liveDir).catch(() => {});
          }
        }
      } else if (age >= STALE_MS || age < -24 * STALE_MS) {
        await rmQuiet(full);
      }
    }
  }

  // ---- record ----

  private async writeRecord(change: (raw: Obj) => void, warnings: string[]): Promise<void> {
    const state = readRecordFile(this.recordFile);
    if (state.blocked) throw new SkillInstallError(`skills.json ${state.blocked}; nothing was changed. Fix or move the file, then try again.`);
    if (state.corrupt) {
      const bad = `${this.recordFile}.bad`;
      try {
        await fsp.rm(bad, { force: true });
        await this.renameFn(this.recordFile, bad);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new SkillInstallError(`skills.json can't be read (${state.corrupt}) and couldn't be set aside; nothing was changed.`);
      }
      warnings.push(`skills.json couldn't be read (${state.corrupt}); it was kept as skills.json.bad and a new one started.`);
    }
    const raw: Obj = { ...state.raw };
    change(raw);
    const data = { version: RECORD_VERSION, skills: raw };
    await fsp.mkdir(path.dirname(this.recordFile), { recursive: true });
    const tmp = path.join(path.dirname(this.recordFile), `.skills.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { flag: "wx" });
      await this.renameFn(tmp, this.recordFile);
    } catch (e) {
      await rmQuiet(tmp);
      throw new RecordSaveError(errCode(e));
    }
  }

  private makeRecord(target: InstallTarget, hashes: Record<string, string>, licence: string | undefined): InstalledRecord {
    const lic = target.licence ?? licence;
    return {
      source: `${target.owner}/${target.repo}`,
      path: target.path,
      commit: target.commit,
      badge: target.badge,
      ...(lic ? { licence: lic } : {}),
      url: target.url,
      ...(target.ref ? { ref: target.ref } : {}),
      installedAt: new Date(this.now()).toISOString(),
      files: Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b))),
    };
  }

  // ---- operations ----

  private async installNow(from: IndexEntry | InstallTarget | string, progress: (p: InstallProgress) => void): Promise<InstallResult> {
    const warnings: string[] = [];
    progress({ phase: "resolving", done: 0, total: 0 });
    const target = typeof from === "string" ? await this.resolveLinkNow(from) : "source" in from ? this.targetFromEntry(from) : checkTarget(from);
    const name = target.folder;
    const problem = skillNameProblem(name);
    if (problem) throw new SkillInstallError(`Refused: ${shown(name)} can't be a skill name (${problem}).`);
    this.assertWritable();
    await this.recover(warnings);
    this.refuseExisting(name);
    const files = await this.list(target, progress);
    const staged = await this.stage(target, files, progress);
    progress({ phase: "saving", done: files.length, total: files.length });
    const final = path.join(this.skillsDir, name);
    try {
      this.refuseExisting(name);
      await this.renameFn(staged.dir, final);
    } catch (e) {
      await rmQuiet(staged.dir);
      if (e instanceof SkillInstallError) throw e;
      throw new SkillInstallError(`The skill couldn't be put in place (${(e as NodeJS.ErrnoException).code ?? "error"}); nothing was installed.`);
    }
    const record = this.makeRecord(target, staged.hashes, staged.licence);
    try {
      await this.writeRecord((raw) => {
        for (const k of Object.keys(raw)) if (k.toLowerCase() === name.toLowerCase()) delete raw[k];
        raw[name] = record;
      }, warnings);
    } catch (e) {
      if (await this.discard(final)) throw e;
      // The complete folder stays rather than a half-deleted one.
      throw new SkillInstallError(`"${name}" is in place, but skills.json couldn't be saved (${errCode(e)}) and the folder couldn't be taken back; it works as a hand-made skill (remove it in /skills, then install again to track updates).`);
    }
    return { name, record, warnings };
  }

  private refuseExisting(name: string): void {
    const there = this.existing(name);
    if (there === undefined) return;
    if (this.installed()[name.toLowerCase()]) throw new SkillInstallError(`"${there}" is already installed — use update.`);
    throw new SkillInstallError(`A skill folder named "${there}" already exists; remove it first.`);
  }

  /** Deletes every `.old-…-<name>` backup of a skill (any age). */
  private async dropBackups(name: string): Promise<void> {
    let names: string[];
    try {
      names = await fsp.readdir(this.skillsDir);
    } catch {
      return;
    }
    for (const n of names) {
      const m = /^\.old-[0-9a-z]{1,12}-[0-9a-f]{8}-(.+)$/.exec(n);
      if (m && m[1].toLowerCase() === name.toLowerCase()) await rmQuiet(path.join(this.skillsDir, n));
    }
  }

  /**
   * Moves a folder out of the loader's sight, then deletes it (a leftover is cleaned later). False
   * when it can't be moved: it is then left whole (never deleted in place, which could leave half a
   * skill visible).
   */
  private async discard(dir: string): Promise<boolean> {
    const away = path.join(this.skillsDir, workName(this.now(), "removing"));
    try {
      await this.renameFn(dir, away);
    } catch {
      return false;
    }
    await rmQuiet(away);
    return true;
  }

  private async planNow(name: string, progress: (p: InstallProgress) => void): Promise<UpdatePlan> {
    const record = this.installed()[name.toLowerCase()];
    if (!record) throw new SkillInstallError(`"${cleanText(name, NAME_MAX)}" wasn't installed from GitHub, so it can't be updated.`);
    const actual = this.existing(name);
    const realName = actual ?? name;
    progress({ phase: "resolving", done: 0, total: 0 });
    const [owner, repo] = record.source.split("/");
    const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    let commit: string | undefined;
    if (record.ref) {
      // The branch or tag it was installed from; never quietly another one.
      commit = await this.commitOf(api, record.ref, false);
      if (!commit) throw new SkillInstallError(`The branch or tag "${record.ref}" is gone from ${record.source}; remove "${realName}" and install it again from another link.`);
    } else commit = await this.commitOf(api, await this.defaultBranch(api), true);
    const folder = record.path ? record.path.slice(record.path.lastIndexOf("/") + 1) : repo;
    // Following a recorded ref (not the default branch): official only if that commit is on it.
    let badge = badgeOf(owner, repo);
    if (badge === "official" && record.ref && !(await this.onDefaultBranch(api, commit, record.ref))) badge = "community";
    const target: InstallTarget = {
      owner,
      repo,
      path: record.path,
      commit,
      folder,
      badge,
      ...(record.licence ? { licence: record.licence } : {}),
      url: folderUrl(owner, repo, commit, record.path),
      ...(record.ref ? { ref: record.ref } : {}),
    };
    const files = await this.list(target, progress);
    const next = new Map(files.map((f) => [f.path, f]));
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    const local: LocalChange[] = [];
    const onDisk = actual ? scanLocal(path.join(this.skillsDir, actual)) : new Map<string, Uint8Array | null>();
    for (const [rel, hash] of Object.entries(record.files)) {
      const body = onDisk.get(rel);
      const nf = next.get(rel);
      if (!nf) removed.push(rel);
      if (body === undefined) local.push({ path: rel, change: "deleted" });
      else if (body === null || sha256(body) !== hash) local.push({ path: rel, change: "edited" });
      else if (nf && gitBlobSha(body, nf.sha.length === 64 ? "sha256" : "sha1") !== nf.sha) changed.push(rel);
    }
    for (const f of files) if (!Object.hasOwn(record.files, f.path)) added.push(f.path);
    for (const rel of onDisk.keys()) if (!Object.hasOwn(record.files, rel)) local.push({ path: rel, change: "added" });
    const sort = (a: string, b: string) => a.localeCompare(b);
    local.sort((a, b) => sort(a.path, b.path));
    return {
      name: realName,
      fromCommit: record.commit,
      target,
      files,
      added: added.sort(sort),
      removed: removed.sort(sort),
      changed: changed.sort(sort),
      local,
      upToDate: commit === record.commit && added.length === 0 && removed.length === 0 && changed.length === 0 && local.length === 0,
    };
  }

  private async applyNow(plan: UpdatePlan, progress: (p: InstallProgress) => void): Promise<InstallResult> {
    const warnings: string[] = [];
    const name = plan.name;
    if (skillNameProblem(name)) throw new SkillInstallError("That update plan isn't valid.");
    const record = this.installed()[name.toLowerCase()];
    if (!record || record.commit !== plan.fromCommit) throw new SkillInstallError(`"${name}" changed since the update was checked; check again.`);
    const target = checkTarget(plan.target);
    if (`${target.owner}/${target.repo}`.toLowerCase() !== record.source.toLowerCase() || target.path !== record.path) throw new SkillInstallError("That update plan isn't valid.");
    // The plan's listing is re-checked (it is pinned to the commit; checking is cheap).
    if (!Array.isArray(plan.files)) throw new SkillInstallError("That update plan isn't valid.");
    const files = checkTree(plan.files.map((f) => ({ path: f.path, type: "blob", mode: "100644", sha: f.sha, size: f.size })));
    this.assertWritable();
    await this.recover(warnings);
    const staged = await this.stage(target, files, progress);
    progress({ phase: "saving", done: files.length, total: files.length });
    const actual = this.existing(name);
    const final = path.join(this.skillsDir, actual ?? name);
    const old = path.join(this.skillsDir, workName(this.now(), "old", actual ?? name));
    let moved = false;
    try {
      if (actual !== undefined) {
        await this.renameFn(final, old);
        moved = true;
      }
      await this.renameFn(staged.dir, final);
    } catch (e) {
      let restored = true;
      if (moved) await this.renameFn(old, final).catch(() => (restored = false));
      await rmQuiet(staged.dir);
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      throw new SkillInstallError(
        restored
          ? `The update couldn't be put in place (${code}); "${name}" is unchanged.`
          : `The update couldn't be put in place (${code}); the previous "${name}" will be restored the next time skills change.`,
      );
    }
    const next = this.makeRecord(target, staged.hashes, staged.licence);
    const save = () =>
      this.writeRecord((raw) => {
        for (const k of Object.keys(raw)) if (k.toLowerCase() === name.toLowerCase()) delete raw[k];
        raw[actual ?? name] = next;
      }, warnings);
    try {
      await save();
    } catch (e) {
      const code = errCode(e);
      // Put the old version back so the folder and the record agree.
      const away = path.join(this.skillsDir, workName(this.now(), "removing"));
      let newLive = true;
      try {
        await this.renameFn(final, away);
        newLive = false;
      } catch {
        // the new version stays live (handled below)
      }
      if (!newLive) {
        let restored = !moved;
        if (moved) {
          try {
            await this.renameFn(old, final);
            restored = true;
          } catch {
            // try to put the new version back instead
          }
        }
        if (restored) {
          await rmQuiet(away);
          throw new SkillInstallError(`skills.json couldn't be saved (${code}); "${name}" is unchanged.`);
        }
        try {
          await this.renameFn(away, final);
          newLive = true;
        } catch {
          // Neither is in place: the backup (.old-) is put back by the next change; `away` is spare.
          await rmQuiet(away);
          throw new SkillInstallError(`skills.json couldn't be saved (${code}) and "${name}" couldn't be put back yet; the previous version will be restored the next time skills change.`);
        }
      }
      // The new version is live under the old record: record it after all, or leave the backup for recover().
      try {
        await save();
      } catch {
        throw new SkillInstallError(
          moved
            ? `The update of "${name}" is in place but skills.json couldn't be saved (${code}); the previous version is kept and will be restored the next time skills change.`
            : `The update of "${name}" is in place but skills.json couldn't be saved (${code}); it still lists the earlier version, so /skills may show local changes until "${name}" is updated again.`,
        );
      }
      warnings.push(`skills.json was saved on a second try.`);
    }
    if (moved) await rmQuiet(old);
    return { name: actual ?? name, record: next, warnings };
  }

  private async removeNow(name: string): Promise<{ warnings: string[] }> {
    const warnings: string[] = [];
    if (skillNameProblem(name)) throw new SkillInstallError(`There is no skill named ${shown(name)}.`);
    this.assertWritable();
    await this.recover(warnings);
    const actual = this.existing(name);
    const hadRecord = this.installed()[name.toLowerCase()] !== undefined;
    if (actual === undefined && !hadRecord) throw new SkillInstallError(`There is no skill named ${shown(name)}.`);
    if (actual !== undefined) {
      const full = path.join(this.skillsDir, actual);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        throw new SkillInstallError(`"${actual}" can't be read.`);
      }
      if (!st.isDirectory() || st.isSymbolicLink()) throw new SkillInstallError(`"${actual}" isn't a skill folder.`);
      const away = path.join(this.skillsDir, workName(this.now(), "removing", actual));
      try {
        await this.renameFn(full, away);
      } catch (e) {
        throw new SkillInstallError(`"${actual}" couldn't be removed (${(e as NodeJS.ErrnoException).code ?? "error"}); is a file in it open?`);
      }
      await rmQuiet(away);
    }
    if (hadRecord) {
      const drop = () =>
        this.writeRecord((raw) => {
          for (const k of Object.keys(raw)) if (k.toLowerCase() === name.toLowerCase()) delete raw[k];
        }, warnings);
      try {
        await drop();
      } catch (e) {
        if (actual === undefined) throw e; // nothing was removed: the record error is accurate
        try {
          await drop();
        } catch {
          throw new SkillInstallError(`"${actual}" was removed, but skills.json couldn't be updated (${errCode(e)}); it is still listed there until you remove "${actual}" again.`);
        }
      }
    }
    // Backups of this skill from an unfinished update go too (they must not bring it back), but
    // only once the record no longer lists it: while it does, a backup may be its only copy.
    await this.dropBackups(name);
    return { warnings };
  }
}

// ---- helpers ----

function badgeOf(owner: string, repo: string): SkillBadge {
  return owner.toLowerCase() === "anthropics" && repo.toLowerCase() === "skills" ? "official" : "community";
}

/** A target handed back by a caller (e.g. inside a plan) is checked like anything else. */
function checkTarget(t: InstallTarget): InstallTarget {
  if (!isObj(t) || typeof t.owner !== "string" || typeof t.repo !== "string" || !OWNER.test(t.owner) || !REPO.test(t.repo)) throw new SkillInstallError("That skill's source isn't a GitHub repository.");
  if (typeof t.commit !== "string" || !SHA.test(t.commit)) throw new SkillInstallError("That skill's commit isn't valid.");
  if (typeof t.path !== "string" || (t.path !== "" && relPathProblem(t.path))) throw new SkillInstallError("That skill's folder isn't a safe path.");
  const folder = t.path ? t.path.slice(t.path.lastIndexOf("/") + 1) : t.repo;
  return {
    owner: t.owner,
    repo: t.repo,
    path: t.path,
    commit: t.commit,
    folder,
    // Never upgraded: a sha link resolveLink found off anthropics/skills' default branch stays community.
    badge: badgeOf(t.owner, t.repo) === "official" && t.badge === "official" ? "official" : "community",
    ...(typeof t.licence === "string" && t.licence ? { licence: cleanText(t.licence, LICENCE_MAX) } : {}),
    url: folderUrl(t.owner, t.repo, t.commit, t.path),
    ...(validRef(t.ref) ? { ref: t.ref } : {}),
  };
}

/** `.<kind>-<time>-<random>[-<name>]`: the time lets a later run tell a crash's leftovers from work in progress. */
function workName(at: number, kind: "staging" | "old" | "removing", name?: string): string {
  return `.${kind}-${Math.max(0, Math.floor(at)).toString(36)}-${randomBytes(4).toString("hex")}${name ? `-${name}` : ""}`;
}

async function rmQuiet(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

function safeProgress(fn?: (p: InstallProgress) => void): (p: InstallProgress) => void {
  return (p) => {
    try {
      fn?.(p);
    } catch {
      // a broken progress callback never stops an install
    }
  };
}

/** The regular files under `dir` (relative `/` paths → bytes; null when too large to compare). Links are reported, never followed. */
function scanLocal(dir: string): Map<string, Uint8Array | null> {
  const out = new Map<string, Uint8Array | null>();
  const walk = (d: string, rel: string) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.size >= LOCAL_SCAN_MAX) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          out.set(r, st.size > 4 * SKILL_MAX_BYTES ? null : fs.readFileSync(full));
        } catch {
          out.set(r, null);
        }
      } else out.set(r, null);
    }
  };
  walk(dir, "");
  return out;
}

/** True when `dir` holds exactly the recorded files with the recorded sha256s. */
function folderMatches(dir: string, files: Record<string, string>): boolean {
  const onDisk = scanLocal(dir);
  const want = Object.entries(files);
  if (onDisk.size !== want.length) return false;
  return want.every(([rel, hash]) => {
    const body = onDisk.get(rel);
    return body !== undefined && body !== null && sha256(body) === hash;
  });
}

/** Runs `fn` over `items`, at most `limit` at a time; on the first failure starts no more, waits, rethrows it. */
async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { e: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (e) {
        failure ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.e;
}
