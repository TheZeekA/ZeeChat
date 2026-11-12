// The index of public skills that `/skills` searches (spec calls 1, 8, 12; plan Task 7).
//
// Sources are GitHub repositories holding skill folders (a folder with a `SKILL.md`). Per source,
// once every 24 h: `GET /repos/<o>/<r>` (default branch and licence), `GET .../commits/<branch>` (the
// commit, as a bare sha: tiny), then one `GET .../git/trees/<commit>?recursive=1`; then the first
// 4 KB of each `SKILL.md` from raw.githubusercontent.com (pinned to that commit, at most 4 at a
// time) for its front matter. When the commit hasn't changed, the tree and the files aren't read
// again; a SKILL.md whose blob sha is unchanged isn't read again either. Everything lands in
// `<data dir>\cli\skills-index.json`, written atomically and only with completed sources; a source
// that fails part-way (rate limit, network) keeps its previous entries and records the error. A
// cache file that is corrupt or of another version is ignored and rebuilt, never fatal.
//
// Default sources (chosen 2026-11-12; licences from the GitHub repo API's `license` field and the
// repos' READMEs):
// - anthropics/skills (path `skills`): Anthropic's official repository, badge "official". No
//   repo-wide licence file; the README says many skills are Apache-2.0, and some (the document
//   skills) carry their own terms in the skill's `license` front matter / LICENSE.txt, which the
//   entry shows when present.
// - obra/superpowers (path `skills`): MIT. The largest and most active community collection
//   (300k+ stars, pushed weekly); a workflow-skills library (TDD, debugging, planning, review).
// - K-Dense-AI/claude-scientific-skills (path `skills`): MIT. ~180 science/data skills (57k
//   stars, active); individual skills may state their own licence in front matter (shown).
// - huggingface/skills (path `skills`): Apache-2.0. Hugging Face's own collection (ML,
//   datasets, the hf CLI), active, from a known publisher.
// Rejected: ComposioHQ/awesome-claude-skills (no licence on the repo), travisvn/awesome-claude-skills
// (a link list, not SKILL.md folders).
//
// Everything GitHub sends is untrusted: JSON read field by field, sizes capped, names and
// descriptions cleaned and capped like installed skills (load.ts).

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { cleanText, DESCRIPTION_MAX, NAME_MAX, parseFrontMatter } from "./load";
import { clampResetAt, GitHubAuthError, GitHubClient, GitHubRateLimitError, rateLimitMessage, type GitHubTransport } from "./github";

export const INDEX_VERSION = 1;
export const INDEX_TTL_MS = 24 * 60 * 60 * 1000;
/** Bytes of each SKILL.md read for its front matter. */
export const SKILL_HEAD_BYTES = 4096;
export const FETCH_CONCURRENCY = 4;
export const MAX_SKILLS_PER_SOURCE = 2000;
export const MAX_USER_SOURCES = 20;
const REPO_MAX_BYTES = 1024 * 1024;
const TREE_MAX_BYTES = 16 * 1024 * 1024;
const INDEX_FILE_MAX_BYTES = 32 * 1024 * 1024;
const TAG_MAX = 32;
const TAGS_MAX = 10;
const LICENCE_MAX = 80;
const PATH_MAX = 400;

export type SkillBadge = "official" | "community";

export interface SourceSpec {
  /** `owner/repo` or `owner/repo/sub/path`, as written (the cache key is its lower-case form). */
  spec: string;
  owner: string;
  repo: string;
  /** Only SKILL.md files under this folder are indexed ("" = the whole repository). */
  path: string;
  badge: SkillBadge;
  /** Shown when GitHub reports no licence for the repository. */
  licence?: string;
}

export const DEFAULT_SOURCES: readonly SourceSpec[] = [
  { spec: "anthropics/skills/skills", owner: "anthropics", repo: "skills", path: "skills", badge: "official", licence: "Apache-2.0 (most skills; see each skill)" },
  { spec: "obra/superpowers/skills", owner: "obra", repo: "superpowers", path: "skills", badge: "community", licence: "MIT" },
  { spec: "K-Dense-AI/claude-scientific-skills/skills", owner: "K-Dense-AI", repo: "claude-scientific-skills", path: "skills", badge: "community", licence: "MIT" },
  { spec: "huggingface/skills/skills", owner: "huggingface", repo: "skills", path: "skills", badge: "community", licence: "Apache-2.0" },
];

export interface IndexEntry {
  /** The front matter's name (cleaned, ≤ 64). */
  name: string;
  description: string;
  tags: string[];
  /** `owner/repo`. */
  source: string;
  /** The source setting this came from (`owner/repo[/path]`). */
  sourceSpec: string;
  /** The skill's folder inside the repository ("" when SKILL.md is at the root). */
  path: string;
  /** The folder's own name (the repo name for a root skill): the name an install uses. */
  folder: string;
  badge: SkillBadge;
  licence?: string;
  /** The commit indexed (40 hex). */
  commit: string;
  /** The SKILL.md blob sha (to skip re-reading an unchanged file). */
  sha: string;
  /** The folder on github.com at that commit. */
  url: string;
}

interface SourceRecord {
  fetchedAt: number;
  commit: string;
  licence?: string;
  entries: IndexEntry[];
  /** The last refresh failed (entries are from before it). */
  error?: string;
  errorAt?: number;
}

interface IndexFile {
  version: number;
  builtAt: number;
  /** A rate limit was hit; no GitHub calls before this time. */
  rateLimitedUntil?: number;
  sources: Record<string, SourceRecord>;
}

export interface IndexProgress {
  source: string;
  phase: "listing" | "reading" | "done" | "failed";
  done: number;
  total: number;
}

export interface EnsureResult {
  /** Settings problems, failed sources, the rate-limit message: show them all. */
  warnings: string[];
  /** True when a rate limit stopped this build. */
  rateLimited: boolean;
}

export const skillsIndexPath = (dataDir: string) => path.join(dataDir, "cli", "skills-index.json");

// ---- sources ----

export const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

/** A `skills.sources` entry, strictly checked; a reason when it isn't valid. */
export function parseSourceSpec(raw: unknown): SourceSpec | { error: string } {
  if (typeof raw !== "string") return { error: "not text" };
  const s = raw.trim().replace(/\/+$/, "");
  if (s.length === 0 || s.length > 300) return { error: "empty or too long" };
  if (/:|\\|\s/.test(s)) return { error: "write owner/repo or owner/repo/folder, not a link" };
  const parts = s.split("/");
  if (parts.length < 2 || parts.length > 12) return { error: "write owner/repo or owner/repo/folder" };
  const [owner, repo, ...sub] = parts;
  if (!OWNER.test(owner)) return { error: "not a GitHub owner name" };
  if (!REPO.test(repo) || repo === "." || repo === "..") return { error: "not a GitHub repository name" };
  for (const seg of sub) if (!SEGMENT.test(seg) || seg === "." || seg === "..") return { error: "the folder has an invalid part" };
  const official = owner.toLowerCase() === "anthropics" && repo.toLowerCase() === "skills";
  return { spec: s, owner, repo, path: sub.join("/"), badge: official ? "official" : "community" };
}

const keyOf = (s: SourceSpec) => s.spec.toLowerCase();

/** The defaults plus valid `skills.sources` entries (duplicates dropped); invalid entries warned. */
export function resolveSources(user: readonly unknown[] | undefined, defaults: readonly SourceSpec[] = DEFAULT_SOURCES): { sources: SourceSpec[]; warnings: string[] } {
  const sources = [...defaults];
  const seen = new Set(sources.map(keyOf));
  const warnings: string[] = [];
  const list = Array.isArray(user) ? user : [];
  if (list.length > MAX_USER_SOURCES) warnings.push(`skills.sources: only the first ${MAX_USER_SOURCES} sources are used.`);
  for (const raw of list.slice(0, MAX_USER_SOURCES)) {
    const r = parseSourceSpec(raw);
    if ("error" in r) {
      warnings.push(`skills.sources: skipped "${cleanText(String(raw), 80)}" (${r.error}).`);
      continue;
    }
    if (seen.has(keyOf(r))) continue;
    seen.add(keyOf(r));
    sources.push(r);
  }
  return { sources, warnings };
}

// ---- reading untrusted data ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REF = /^[A-Za-z0-9._/-]{1,255}$/;

/** `tags`/`keywords` front matter: `[a, b]`, `a, b`, or a `- a` list (joined by the parser). */
export function parseTags(v: string | undefined): string[] {
  if (!v) return [];
  let s = v.slice(0, 2000).trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const out: string[] = [];
  for (const part of s.split(/\s*,\s*|\s+-\s+|^-\s+/)) {
    const t = cleanText(part.trim().replace(/^["']|["']$/g, ""), TAG_MAX);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

function folderUrl(owner: string, repo: string, commit: string, dir: string): string {
  return `https://github.com/${owner}/${repo}/tree/${commit}${dir ? `/${encodePath(dir)}` : ""}`;
}

/** An index entry from a SKILL.md's head; undefined when it has no front matter with a name. */
export function entryFromSkillFile(text: string, truncated: boolean, at: { src: SourceSpec; dir: string; sha: string; commit: string; licence?: string }): IndexEntry | undefined {
  let fm = parseFrontMatter(text);
  // Front matter longer than the bytes read: parse what arrived (each value is capped anyway).
  if (!fm && truncated) fm = parseFrontMatter(`${text}\n---`);
  if (!fm) return undefined;
  const name = cleanText(fm.name ?? "", NAME_MAX);
  if (!name) return undefined;
  const ownLicence = fm.license ?? fm.licence;
  const licence = ownLicence ? cleanText(ownLicence, LICENCE_MAX) : at.licence;
  const folder = at.dir ? at.dir.slice(at.dir.lastIndexOf("/") + 1) : at.src.repo;
  return {
    name,
    description: cleanText(fm.description ?? "", DESCRIPTION_MAX),
    tags: parseTags(fm.tags ?? fm.keywords),
    source: `${at.src.owner}/${at.src.repo}`,
    sourceSpec: at.src.spec,
    path: at.dir,
    folder,
    badge: at.src.badge,
    ...(licence ? { licence } : {}),
    commit: at.commit,
    sha: at.sha,
    url: folderUrl(at.src.owner, at.src.repo, at.commit, at.dir),
  };
}

/** An entry read back from the cache file (which is checked like anything else). */
function entryFromCache(v: unknown, src: SourceSpec): IndexEntry | undefined {
  if (!isObj(v)) return undefined;
  const { name, description, path: dir, commit, sha, licence } = v;
  if (typeof name !== "string" || typeof dir !== "string" || typeof commit !== "string" || typeof sha !== "string") return undefined;
  if (!SHA.test(commit) || !/^[0-9a-f]{40,64}$/.test(sha) || dir.length > PATH_MAX || !safeRepoPath(dir === "" ? "SKILL.md" : `${dir}/SKILL.md`) || (dir === "" && !safeSegment(src.repo))) return undefined;
  const n = cleanText(name, NAME_MAX);
  if (!n) return undefined;
  const tags = Array.isArray(v.tags) ? v.tags.filter((t): t is string => typeof t === "string").slice(0, TAGS_MAX).map((t) => cleanText(t, TAG_MAX)).filter(Boolean) : [];
  const lic = typeof licence === "string" ? cleanText(licence, LICENCE_MAX) : "";
  return {
    name: n,
    description: typeof description === "string" ? cleanText(description, DESCRIPTION_MAX) : "",
    tags,
    source: `${src.owner}/${src.repo}`,
    sourceSpec: src.spec,
    path: dir,
    folder: dir ? dir.slice(dir.lastIndexOf("/") + 1) : src.repo,
    badge: src.badge,
    ...(lic ? { licence: lic } : {}),
    commit,
    sha,
    url: folderUrl(src.owner, src.repo, commit, dir),
  };
}

const RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

/** A path segment usable as a Windows folder name: no `.`/`..`, invalid or invisible characters, trailing dot/space, reserved names. */
export function safeSegment(seg: string): boolean {
  return (
    seg !== "" &&
    seg !== "." &&
    seg !== ".." &&
    !/[\\:*?<>|"\p{Cc}\p{Cf}]/u.test(seg) &&
    !/[. ]$/.test(seg) &&
    !RESERVED_NAME.test(seg)
  );
}

/** A repository path to a SKILL.md that is safe to name: relative, every segment a safe Windows name. */
function safeRepoPath(p: string): boolean {
  if (p.length > PATH_MAX || p.startsWith("/")) return false;
  return p.split("/").every(safeSegment);
}

/** Reads the cache file; undefined (rebuild) when missing, corrupt, too big or of another version. */
export function readIndexFile(file: string, sources: readonly SourceSpec[]): IndexFile | undefined {
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > INDEX_FILE_MAX_BYTES) return undefined;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObj(data) || data.version !== INDEX_VERSION || !isObj(data.sources)) return undefined;
  const out: IndexFile = { version: INDEX_VERSION, builtAt: typeof data.builtAt === "number" ? data.builtAt : 0, sources: {} };
  if (typeof data.rateLimitedUntil === "number" && Number.isFinite(data.rateLimitedUntil)) out.rateLimitedUntil = data.rateLimitedUntil;
  const byKey = new Map(sources.map((s) => [keyOf(s), s]));
  for (const [key, rec] of Object.entries(data.sources)) {
    const src = byKey.get(key);
    if (!src || !isObj(rec) || typeof rec.fetchedAt !== "number" || !Number.isFinite(rec.fetchedAt) || typeof rec.commit !== "string" || !Array.isArray(rec.entries)) continue;
    if (rec.commit !== "" && !SHA.test(rec.commit)) continue;
    const r: SourceRecord = {
      fetchedAt: rec.fetchedAt,
      commit: rec.commit,
      entries: rec.entries.slice(0, MAX_SKILLS_PER_SOURCE).flatMap((e) => entryFromCache(e, src) ?? []),
    };
    if (typeof rec.licence === "string") r.licence = cleanText(rec.licence, LICENCE_MAX);
    if (typeof rec.error === "string") r.error = cleanText(rec.error, 300);
    if (typeof rec.errorAt === "number") r.errorAt = rec.errorAt;
    out.sources[key] = r;
  }
  return out;
}

type Rename = (from: string, to: string) => Promise<void>;

/** Writes the cache atomically (a temp file in the same folder, then a rename). */
export async function writeIndexFile(file: string, data: IndexFile, rename: Rename = (a, b) => fsp.rename(a, b)): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fsp.writeFile(tmp, JSON.stringify(data), { flag: "wx" });
    await rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// ---- the index ----

export interface SkillIndexOptions {
  /** `skillsIndexPath(dataDir)`. */
  file: string;
  /** Settings `skills.sources`. */
  sources?: readonly unknown[];
  /** Test seam: the built-in sources (default DEFAULT_SOURCES). */
  defaults?: readonly SourceSpec[];
  /** Settings `skills.github_token` (already resolved from `{env:}`). */
  token?: string;
  /** Test seam: the HTTP transport (default: the host's). */
  transport?: GitHubTransport;
  now?: () => number;
  ttlMs?: number;
  /** Test seam: the cache file's final rename. */
  rename?: Rename;
}

class SourceFailed extends Error {}

interface RefreshState {
  /** Entries read so far (shown when the source fails with nothing cached). */
  found: IndexEntry[];
  /** SKILL.md files to read (for progress). */
  total: number;
  /** Warnings for a source that otherwise succeeded. */
  notes: string[];
}

export class SkillIndex {
  readonly sources: readonly SourceSpec[];
  private readonly sourceWarnings: string[];
  private readonly file: string;
  private readonly gh: GitHubClient;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly rename: Rename | undefined;
  private data: IndexFile | undefined;
  /** Entries from a source that failed with no earlier entries: shown, never written. */
  private readonly partial = new Map<string, IndexEntry[]>();
  /** Entries found so far by a source being read right now (shown while it runs, never written). */
  private readonly building = new Map<string, IndexEntry[]>();
  private pending: Promise<EnsureResult> | undefined;

  constructor(opts: SkillIndexOptions) {
    const r = resolveSources(opts.sources, opts.defaults);
    this.sources = r.sources;
    this.sourceWarnings = r.warnings;
    this.file = opts.file;
    this.now = opts.now ?? Date.now;
    this.gh = new GitHubClient({ ...(opts.transport ? { transport: opts.transport } : {}), ...(opts.token ? { token: opts.token } : {}), now: this.now });
    this.ttl = opts.ttlMs ?? INDEX_TTL_MS;
    this.rename = opts.rename;
  }

  private load(): IndexFile {
    this.data ??= readIndexFile(this.file, this.sources) ?? { version: INDEX_VERSION, builtAt: 0, sources: {} };
    return this.data;
  }

  /** True when every source is cached and fresh (no GitHub calls needed). */
  isFresh(): boolean {
    const d = this.load();
    return this.sources.every((s) => {
      const r = d.sources[keyOf(s)];
      return r !== undefined && !r.error && this.now() - r.fetchedAt < this.ttl;
    });
  }

  /**
   * Every entry known now (cached or just fetched), official first, then by name. While `ensure`
   * reads a source with nothing cached, the entries found so far are included (partial results
   * for `/skills`; they are never written to the cache until the source completes).
   */
  entries(): IndexEntry[] {
    const d = this.load();
    const out: IndexEntry[] = [];
    for (const s of this.sources) out.push(...(d.sources[keyOf(s)]?.entries ?? this.partial.get(keyOf(s)) ?? this.building.get(keyOf(s)) ?? []));
    return out.sort(byBadgeThenName);
  }

  /**
   * Entries matching `query` (case-insensitive; every word must appear in the name, description or
   * tags), name matches first. An empty query lists everything.
   */
  search(query: string): IndexEntry[] {
    const all = this.entries();
    const q = query.trim().toLowerCase();
    if (!q) return all;
    const words = q.split(/\s+/);
    const scored: { e: IndexEntry; score: number }[] = [];
    for (const e of all) {
      const name = e.name.toLowerCase();
      const tags = e.tags.map((t) => t.toLowerCase());
      const hay = `${name}\n${e.description.toLowerCase()}\n${tags.join("\n")}\n${e.folder.toLowerCase()}`;
      if (!words.every((w) => hay.includes(w))) continue;
      let score: number;
      if (name === q) score = 0;
      else if (name.startsWith(q)) score = 1;
      else if (name.includes(q)) score = 2;
      else if (words.every((w) => name.includes(w))) score = 3;
      else if (words.every((w) => tags.some((t) => t.includes(w)))) score = 4;
      else score = 5;
      scored.push({ e, score });
    }
    return scored.sort((a, b) => a.score - b.score || byBadgeThenName(a.e, b.e)).map((x) => x.e);
  }

  /**
   * Brings the index up to date: refreshes every source older than 24 h (or failed last time).
   * Never throws; problems come back as warnings, and whatever was found is searchable. Calls made
   * while one is running share it.
   */
  ensure(onProgress?: (p: IndexProgress) => void): Promise<EnsureResult> {
    this.pending ??= this.build(onProgress).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async build(onProgress?: (p: IndexProgress) => void): Promise<EnsureResult> {
    const d = this.load();
    const warnings = [...this.sourceWarnings];
    const progress = (p: IndexProgress) => {
      try {
        onProgress?.(p);
      } catch {
        // a broken progress callback never stops the build
      }
    };
    const stale = this.sources.filter((s) => {
      const r = d.sources[keyOf(s)];
      return r === undefined || r.error !== undefined || this.now() - r.fetchedAt >= this.ttl;
    });
    if (stale.length === 0) return { warnings, rateLimited: false };
    if (d.rateLimitedUntil !== undefined) {
      // A saved reset time is believed for at most an hour after it was saved (builtAt, set with it).
      d.rateLimitedUntil = clampResetAt(d.rateLimitedUntil, Math.min(d.builtAt, this.now()));
      if (d.rateLimitedUntil > this.now()) {
        warnings.push(rateLimitMessage(d.rateLimitedUntil, this.now(), this.gh.hasToken));
        return { warnings, rateLimited: true };
      }
    }
    let rateLimited = false;
    let changed = false;
    for (const src of stale) {
      const key = keyOf(src);
      const prev = d.sources[key];
      const state: RefreshState = { found: [], total: 0, notes: [] };
      this.building.set(key, state.found);
      try {
        d.sources[key] = await this.refresh(src, prev, state, progress);
        this.partial.delete(key);
        changed = true;
        for (const n of state.notes) warnings.push(`Skills from ${src.spec}: ${n}`);
        progress({ source: src.spec, phase: "done", done: d.sources[key].entries.length, total: d.sources[key].entries.length });
      } catch (e) {
        const message = this.gh.mask(e instanceof Error ? e.message : String(e));
        progress({ source: src.spec, phase: "failed", done: state.found.length, total: state.total });
        if (prev) {
          // Keep what was there; note the failure (fetchedAt unchanged, so it's retried next time).
          d.sources[key] = { ...prev, error: cleanText(message, 300), errorAt: this.now() };
          changed = true;
        } else if (state.found.length > 0) {
          this.partial.set(key, state.found.sort(byBadgeThenName));
        }
        if (e instanceof GitHubRateLimitError) {
          d.rateLimitedUntil = clampResetAt(e.resetAt, this.now());
          changed = true;
          warnings.push(message);
          rateLimited = true;
          break;
        }
        if (e instanceof GitHubAuthError) {
          // Every other source would be refused the same way.
          warnings.push(message);
          break;
        }
        warnings.push(`Skills from ${src.spec}: ${cleanText(message, 300)}`);
      } finally {
        this.building.delete(key);
      }
    }
    if (changed) {
      if (!rateLimited) delete d.rateLimitedUntil;
      d.builtAt = this.now();
      // Only the current sources are written (a removed source's entries go).
      const keep = new Set(this.sources.map(keyOf));
      for (const k of Object.keys(d.sources)) if (!keep.has(k)) delete d.sources[k];
      try {
        await writeIndexFile(this.file, d, this.rename);
      } catch (e) {
        warnings.push(`The skills index couldn't be saved (${(e as NodeJS.ErrnoException).code ?? "error"}); it will be read again next time.`);
      }
    }
    return { warnings, rateLimited };
  }

  private async getJson(url: string, maxBytes: number, what: string): Promise<unknown> {
    const r = await this.gh.get(url, { maxBytes });
    if (r.status === 404) throw new SourceFailed(`${what} not found (is the repository public?)`);
    if (r.status !== 200) throw new SourceFailed(`GitHub answered ${r.status} for ${what}`);
    if (r.truncated) throw new SourceFailed(`${what} is too large`);
    try {
      return JSON.parse(new TextDecoder().decode(r.body));
    } catch {
      throw new SourceFailed(`GitHub sent ${what} that ZeeChat can't read`);
    }
  }

  private async refresh(src: SourceSpec, prev: SourceRecord | undefined, state: RefreshState, progress: (p: IndexProgress) => void): Promise<SourceRecord> {
    const { found, notes } = state;
    const api = `https://api.github.com/repos/${encodeURIComponent(src.owner)}/${encodeURIComponent(src.repo)}`;
    progress({ source: src.spec, phase: "listing", done: 0, total: 0 });

    const repo = await this.getJson(api, REPO_MAX_BYTES, "the repository");
    if (!isObj(repo) || typeof repo.default_branch !== "string" || !REF.test(repo.default_branch)) throw new SourceFailed("GitHub sent a repository ZeeChat can't read");
    const spdx = isObj(repo.license) && typeof repo.license.spdx_id === "string" && repo.license.spdx_id !== "NOASSERTION" ? cleanText(repo.license.spdx_id, LICENCE_MAX) : "";
    const licence = spdx || src.licence;

    const c = await this.gh.get(`${api}/commits/${encodePath(repo.default_branch)}`, { maxBytes: 200, accept: "application/vnd.github.sha" });
    if (c.status !== 200) throw new SourceFailed(`GitHub answered ${c.status} for the latest commit`);
    const commit = new TextDecoder().decode(c.body).trim();
    if (!SHA.test(commit)) throw new SourceFailed("GitHub sent a commit ZeeChat can't read");

    const base = (entries: IndexEntry[]): SourceRecord => ({ fetchedAt: this.now(), commit, ...(licence ? { licence } : {}), entries });
    if (prev && prev.commit === commit && !prev.error) return base(prev.entries);

    const tree = await this.getJson(`${api}/git/trees/${commit}?recursive=1`, TREE_MAX_BYTES, "the repository's file list");
    if (!isObj(tree) || !Array.isArray(tree.tree)) throw new SourceFailed("GitHub sent a file list ZeeChat can't read");
    if (tree.truncated === true) notes.push("the repository is too large; some skills may be missing");
    const prefix = src.path ? `${src.path}/` : "";
    const files: { dir: string; sha: string; path: string }[] = [];
    let unsafe = 0;
    for (const t of tree.tree) {
      if (!isObj(t) || t.type !== "blob" || typeof t.path !== "string" || typeof t.sha !== "string") continue;
      const p = t.path;
      if (!(p === "SKILL.md" || p.endsWith("/SKILL.md")) || !p.startsWith(prefix) || !/^[0-9a-f]{40,64}$/.test(t.sha)) continue;
      if (p.split("/").includes("node_modules")) continue;
      // A folder Windows can't hold (or a root skill whose repo name can't be a folder) can't be installed.
      if (!safeRepoPath(p) || (p === "SKILL.md" && !safeSegment(src.repo))) {
        unsafe++;
        continue;
      }
      files.push({ dir: p === "SKILL.md" ? "" : p.slice(0, -"/SKILL.md".length), sha: t.sha, path: p });
      if (files.length >= MAX_SKILLS_PER_SOURCE) break;
    }
    if (unsafe > 0) notes.push(`skipped ${unsafe} skill${unsafe === 1 ? "" : "s"} whose folder names Windows can't use`);
    state.total = files.length;

    const before = new Map((prev?.entries ?? []).map((e) => [e.path, e]));
    const entries: (IndexEntry | undefined)[] = new Array(files.length);
    let done = 0;
    progress({ source: src.spec, phase: "reading", done, total: files.length });
    const one = async (i: number) => {
      const f = files[i];
      const old = before.get(f.dir);
      if (old && old.sha === f.sha) {
        entries[i] = { ...old, commit, url: folderUrl(src.owner, src.repo, commit, f.dir), ...(old.licence ? {} : licence ? { licence } : {}) };
      } else {
        const url = `https://raw.githubusercontent.com/${encodeURIComponent(src.owner)}/${encodeURIComponent(src.repo)}/${commit}/${encodePath(f.path)}`;
        const r = await this.gh.get(url, { maxBytes: SKILL_HEAD_BYTES, accept: "text/plain", headers: { Range: `bytes=0-${SKILL_HEAD_BYTES - 1}` } });
        if (r.status === 200 || r.status === 206) {
          const text = new TextDecoder().decode(r.body);
          entries[i] = entryFromSkillFile(text, r.truncated || r.status === 206, { src, dir: f.dir, sha: f.sha, commit, ...(licence ? { licence } : {}) });
        } else if (r.status !== 404) {
          throw new SourceFailed(`GitHub answered ${r.status} for ${cleanText(f.path, 120)}`);
        }
      }
      const e = entries[i];
      if (e) found.push(e);
      done++;
      progress({ source: src.spec, phase: "reading", done, total: files.length });
    };
    await pool(files.length, FETCH_CONCURRENCY, one);
    return base(entries.filter((e): e is IndexEntry => e !== undefined));
  }
}

function byBadgeThenName(a: IndexEntry, b: IndexEntry): number {
  if (a.badge !== b.badge) return a.badge === "official" ? -1 : 1;
  return a.name.localeCompare(b.name) || a.source.localeCompare(b.source) || a.path.localeCompare(b.path);
}

/** Runs `fn(0..n-1)`, at most `limit` at a time; on the first failure starts no more, waits, rethrows it. */
async function pool(n: number, limit: number, fn: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { e: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < n) {
      const i = next++;
      try {
        await fn(i);
      } catch (e) {
        failure ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, n) }, worker));
  if (failure) throw failure.e;
}
