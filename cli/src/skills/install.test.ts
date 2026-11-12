import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitHubClient, GitHubRateLimitError, type GitHubRequest, type GitHubResponse, type GitHubTransport } from "./github";
import type { IndexEntry } from "./index";
import { checkTree, gitBlobSha, parseSkillLink, relPathProblem, SkillInstaller, SkillInstallError, skillsRecordPath, validRef, type InstallTarget } from "./install";
import { loadSkillsSync } from "./load";

// ---- a fake GitHub (no network) ----

const enc = new TextEncoder();
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const json = (v: unknown, status = 200): GitHubResponse => ({ status, headers: {}, body: enc.encode(JSON.stringify(v)), truncated: false });
const notFound = (): GitHubResponse => json({ message: "Not Found" }, 404);
const rateLimited = (): GitHubResponse => ({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock / 1000) + 600) }, body: enc.encode("{}"), truncated: false });

interface FakeCommit {
  files: Record<string, string>;
  /** Extra raw tree entries (paths from the repo root). */
  extra?: Record<string, unknown>[];
  /** The recursive tree of the whole commit says it's truncated. */
  truncated?: boolean;
}
interface FakeRepo {
  owner: string;
  repo: string;
  defaultBranch: string;
  refs: Record<string, string>;
  commits: Record<string, FakeCommit>;
}

interface Call {
  url: string;
  headers: Record<string, string>;
  maxBytes: number;
}

const treeSha = (commit: string, dir: string) => sha1(`tree:${commit}:${dir}`);

function fakeGitHub(repos: FakeRepo[]) {
  const calls: Call[] = [];
  let override: ((url: string, req: GitHubRequest) => GitHubResponse | undefined | Promise<GitHubResponse | undefined>) | undefined;
  const fullTree = (c: FakeCommit, commit: string) => {
    const dirs = new Set<string>();
    const out: Record<string, unknown>[] = [];
    for (const [p, body] of Object.entries(c.files)) {
      const segs = p.split("/");
      for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
      const b = enc.encode(body);
      out.push({ path: p, mode: "100644", type: "blob", sha: gitBlobSha(b), size: b.length });
    }
    for (const d of dirs) out.push({ path: d, mode: "040000", type: "tree", sha: treeSha(commit, d) });
    return [...out, ...(c.extra ?? [])];
  };
  const transport: GitHubTransport = async (url, req) => {
    calls.push({ url, headers: req.headers, maxBytes: req.maxBytes });
    await new Promise((r) => setTimeout(r, 1));
    const o = await override?.(url, req);
    if (o) return o;
    for (const r of repos) {
      const api = `https://api.github.com/repos/${r.owner}/${r.repo}`;
      if (url === api) return json({ default_branch: r.defaultBranch });
      if (url.startsWith(`${api}/commits/`)) {
        const ref = decodeURIComponent(url.slice(`${api}/commits/`.length));
        const sha = r.refs[ref] ?? (r.commits[ref] ? ref : undefined);
        return sha ? { status: 200, headers: {}, body: enc.encode(sha), truncated: false } : json({ message: "No commit found" }, 422);
      }
      if (url.startsWith(`${api}/git/trees/`)) {
        const [sha, query] = url.slice(`${api}/git/trees/`.length).split("?");
        const recursive = query === "recursive=1";
        for (const [commit, c] of Object.entries(r.commits)) {
          const all = fullTree(c, commit);
          let dir: string | undefined;
          if (sha === commit) dir = "";
          else dir = all.find((e) => e.type === "tree" && e.sha === sha)?.path as string | undefined;
          if (dir === undefined) continue;
          if (sha === commit && recursive) return json({ sha, tree: all, truncated: c.truncated === true });
          const prefix = dir ? `${dir}/` : "";
          const under = all.filter((e) => String(e.path).startsWith(prefix)).map((e) => ({ ...e, path: String(e.path).slice(prefix.length) }));
          return json({ sha, tree: recursive ? under : under.filter((e) => !e.path.includes("/")), truncated: false });
        }
        return notFound();
      }
      for (const [commit, c] of Object.entries(r.commits)) {
        const base = `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${commit}/`;
        if (url.startsWith(base)) {
          const p = decodeURIComponent(url.slice(base.length));
          const body = c.files[p];
          if (body === undefined) return { status: 404, headers: {}, body: enc.encode("404: Not Found"), truncated: false };
          const b = enc.encode(body);
          return { status: 200, headers: {}, body: b.slice(0, req.maxBytes), truncated: b.length > req.maxBytes };
        }
      }
    }
    return notFound();
  };
  return {
    calls,
    transport,
    setOverride(o: typeof override) {
      override = o;
    },
    raws: () => calls.filter((c) => c.url.startsWith("https://raw.githubusercontent.com/")),
  };
}

const skillMd = (name: string, extra = "") => `---\nname: ${name}\ndescription: Does ${name} things\n${extra}---\n\n# ${name}\n\nSteps.\n`;

function acme(commits: Record<string, FakeCommit>, refs: Record<string, string> = { main: C1 }): FakeRepo {
  return { owner: "acme", repo: "tools", defaultBranch: "main", refs, commits };
}

const v1 = (): FakeCommit => ({
  files: {
    "skills/pdf/SKILL.md": skillMd("pdf"),
    "skills/pdf/scripts/fill.py": "print('fill')\n",
    "skills/pdf/reference.md": "ref v1\n",
    "skills/pdf/old.md": "old\n",
    "skills/other/SKILL.md": skillMd("other"),
    "README.md": "# tools\n",
  },
});
const v2 = (): FakeCommit => ({
  files: {
    "skills/pdf/SKILL.md": skillMd("pdf"),
    "skills/pdf/scripts/fill.py": "print('fill v2')\n",
    "skills/pdf/reference.md": "ref v1\n",
    "skills/pdf/new.md": "new\n",
    "skills/other/SKILL.md": skillMd("other"),
  },
});

const entry = (over: Partial<IndexEntry> = {}): IndexEntry => ({
  name: "pdf",
  description: "Does pdf things",
  tags: [],
  source: "acme/tools",
  sourceSpec: "acme/tools/skills",
  path: "skills/pdf",
  folder: "pdf",
  badge: "community",
  commit: C1,
  sha: "a".repeat(40),
  url: `https://github.com/acme/tools/tree/${C1}/skills/pdf`,
  ...over,
});

let root: string;
let dataDir: string;
let skillsDir: string;
let recordFile: string;
let clock: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-skinst-"));
  dataDir = path.join(root, "data");
  skillsDir = path.join(dataDir, "cli", "skills");
  recordFile = skillsRecordPath(dataDir);
  clock = Date.UTC(2026, 10, 12, 12, 0, 0);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function installer(gh: ReturnType<typeof fakeGitHub>, opts: { token?: string; rename?: (a: string, b: string) => Promise<void> } = {}) {
  return new SkillInstaller({ dataDir, transport: gh.transport, now: () => clock, ...opts });
}

/** Every file under `dir`, relative, `/`-separated. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(path.join(d, e.name), r);
      } else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

/** Nothing installed, no working folder left, no record written, nothing outside the data folder. */
function expectNothingInstalled() {
  expect(fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir) : []).toEqual([]);
  expect(fs.existsSync(recordFile)).toBe(false);
  expect(fs.readdirSync(root)).toEqual(fs.existsSync(dataDir) ? ["data"] : []);
  if (fs.existsSync(dataDir)) expect(tree(dataDir).filter((p) => !p.startsWith("cli/skills/") && p !== "cli/" && p !== "cli/skills/")).toEqual([]);
}

// ---- tests ----

describe("install from the index", () => {
  it("downloads only the skill's folder, pinned to the commit, and records it", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const progress: string[] = [];
    const r = await installer(gh).install(entry(), (p) => progress.push(p.phase));
    expect(r.name).toBe("pdf");
    expect(tree(path.join(skillsDir, "pdf"))).toEqual(["SKILL.md", "old.md", "reference.md", "scripts/", "scripts/fill.py"]);
    expect(fs.readFileSync(path.join(skillsDir, "pdf", "scripts", "fill.py"), "utf8")).toBe("print('fill')\n");
    // Only this folder's files were read, from raw at the pinned commit; SKILL.md first.
    const raws = gh.raws().map((c) => c.url);
    expect(raws).toHaveLength(4);
    expect(raws[0]).toBe(`https://raw.githubusercontent.com/acme/tools/${C1}/skills/pdf/SKILL.md`);
    expect(raws.every((u) => u.includes(`/${C1}/skills/pdf/`))).toBe(true);
    expect(progress).toContain("downloading");
    expect(progress[progress.length - 1]).toBe("saving");

    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    expect(rec.version).toBe(1);
    expect(rec.skills.pdf).toEqual({
      source: "acme/tools",
      path: "skills/pdf",
      commit: C1,
      badge: "community",
      url: `https://github.com/acme/tools/tree/${C1}/skills/pdf`,
      installedAt: new Date(clock).toISOString(),
      files: {
        "SKILL.md": sha256(skillMd("pdf")),
        "old.md": sha256("old\n"),
        "reference.md": sha256("ref v1\n"),
        "scripts/fill.py": sha256("print('fill')\n"),
      },
    });
    expect(installer(gh).installed().pdf.commit).toBe(C1);
    // The agent's loader sees it.
    const loaded = loadSkillsSync({ userDir: skillsDir });
    expect(loaded.skills.map((s) => s.name)).toEqual(["pdf"]);
    expect(loaded.warnings).toEqual([]);
  });

  it("records the licence (the entry's, else SKILL.md's) and the official badge only for anthropics/skills", async () => {
    const official: FakeRepo = { owner: "anthropics", repo: "skills", defaultBranch: "main", refs: { main: C1 }, commits: { [C1]: { files: { "skills/docx/SKILL.md": skillMd("docx", "license: Proprietary\n") } } } };
    const gh = fakeGitHub([official, acme({ [C1]: v1() })]);
    const inst = installer(gh);
    const a = await inst.install(entry({ source: "anthropics/skills", path: "skills/docx", folder: "docx", badge: "official" }));
    expect(a.record.badge).toBe("official");
    expect(a.record.licence).toBe("Proprietary");
    // A community entry claiming "official" is not believed.
    const b = await inst.install(entry({ badge: "official", licence: "MIT" }));
    expect(b.record.badge).toBe("community");
    expect(b.record.licence).toBe("MIT");
  });

  it("refuses a skill that is already installed, or a folder of that name, without touching it", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    await inst.install(entry());
    const before = fs.readFileSync(recordFile, "utf8");
    await expect(inst.install(entry())).rejects.toThrow(/already installed — use update/);
    fs.mkdirSync(path.join(skillsDir, "Other"));
    fs.writeFileSync(path.join(skillsDir, "Other", "SKILL.md"), skillMd("mine"));
    await expect(inst.install(entry({ path: "skills/other", folder: "other" }))).rejects.toThrow(/folder named "Other" already exists/);
    expect(fs.readFileSync(path.join(skillsDir, "Other", "SKILL.md"), "utf8")).toBe(skillMd("mine"));
    expect(fs.readFileSync(recordFile, "utf8")).toBe(before);
    expect(fs.readdirSync(skillsDir).sort()).toEqual(["Other", "pdf"]);
  });

  it("refuses names Windows can't hold and entries whose folder doesn't match the path", async () => {
    const con: FakeRepo = { owner: "acme", repo: "con", defaultBranch: "main", refs: { main: C1 }, commits: { [C1]: { files: { "SKILL.md": skillMd("con") } } } };
    const gh = fakeGitHub([con]);
    const inst = installer(gh);
    await expect(inst.install(entry({ source: "acme/con", path: "", folder: "con" }))).rejects.toThrow(/can't be a skill name/);
    await expect(inst.install(entry({ path: "skills/pdf", folder: "evil" }))).rejects.toThrow(/doesn't match/);
    await expect(inst.install(entry({ path: "skills/../..", folder: ".." }))).rejects.toThrow(/safe path/);
    await expect(inst.install(entry({ source: "acme/tools/x" }))).rejects.toThrow(/isn't a GitHub repository/);
    await expect(inst.install(entry({ commit: "main" }))).rejects.toThrow(/commit isn't valid/);
    expect(gh.calls).toEqual([]);
    expectNothingInstalled();
  });

  it("walks down to the folder when the repository's tree is too large to list at once", async () => {
    const gh = fakeGitHub([acme({ [C1]: { ...v1(), truncated: true } })]);
    await installer(gh).install(entry());
    expect(tree(path.join(skillsDir, "pdf"))).toContain("scripts/fill.py");
    expect(gh.calls.filter((c) => c.url.includes("/git/trees/")).length).toBe(4); // whole, root, skills, pdf (recursive)
  });
});

describe("Review Focus 1: a malicious tree is refused cleanly", () => {
  const evil = (extra: Record<string, unknown>[], files: Record<string, string> = {}): FakeCommit => ({
    files: { "skills/pdf/SKILL.md": skillMd("pdf"), ...files },
    extra,
  });
  const blob = (p: string, size = 5, over: Record<string, unknown> = {}) => ({ path: p, mode: "100644", type: "blob", sha: sha1(p), size, ...over });

  const cases: [string, Record<string, unknown>[], RegExp][] = [
    ["a .. segment", [blob("skills/pdf/../../escape.txt")], /'\.\.'/],
    ["a .. at the end", [blob("skills/pdf/a/..")], /'\.\.'/],
    ["a drive path", [blob("skills/pdf/C:\\Windows\\evil.txt")], /backslash|drive/],
    ["a drive segment", [blob("skills/pdf/C:/evil.txt")], /drive letter/],
    ["a UNC path", [blob("skills/pdf/\\\\server\\share\\x.txt")], /absolute|backslash/],
    ["an alternate data stream", [blob("skills/pdf/a.txt:stream")], /':'/],
    ["CON", [blob("skills/pdf/CON")], /Windows can't use/],
    ["con.txt", [blob("skills/pdf/docs/con.txt")], /Windows can't use/],
    ["COM1.md", [blob("skills/pdf/COM1.md")], /Windows can't use/],
    ["LPT9", [blob("skills/pdf/lpt9.log")], /Windows can't use/],
    ["nul with a trailing space", [blob("skills/pdf/NUL .txt")], /Windows can't use/],
    ["a folder named AUX", [blob("skills/pdf/aux/x.md")], /Windows can't use/],
    ["a trailing dot", [blob("skills/pdf/x.")], /Windows can't use/],
    ["a trailing space", [blob("skills/pdf/x ")], /Windows can't use/],
    ["a wildcard", [blob("skills/pdf/a*b")], /Windows can't use/],
    ["a control character", [blob("skills/pdf/a\u0007b")], /Windows can't use/],
    ["a bidi override", [blob("skills/pdf/\u202Etxt.exe")], /Windows can't use/],
    ["a short-name alias", [blob("skills/pdf/SKILL~1.MD")], /short name/],
    ["a too-long name", [blob(`skills/pdf/${"a".repeat(256)}`)], /longer than 255|too long/],
    ["a symlink", [blob("skills/pdf/link", 10, { mode: "120000" })], /symbolic link/],
    ["a submodule", [{ path: "skills/pdf/vendor", mode: "160000", type: "commit", sha: sha1("sub") }], /submodule/],
    ["an odd mode", [blob("skills/pdf/x", 1, { mode: "100664" })], /isn't a plain file/],
    ["a 50 MB file", [blob("skills/pdf/big.bin", 50 * 1024 * 1024)], /larger than 5 MB/],
    ["6 MB in all", Array.from({ length: 6 }, (_, i) => blob(`skills/pdf/part${i}.bin`, 1024 * 1024)), /larger than 5 MB in all/],
    ["10,000 files", Array.from({ length: 10_000 }, (_, i) => blob(`skills/pdf/f/${i}.md`, 1)), /more than 200 files/],
    ["201 files", Array.from({ length: 200 }, (_, i) => blob(`skills/pdf/f/${i}.md`, 1)), /more than 200 files/],
    ["a case collision", [blob("skills/pdf/readme.md"), blob("skills/pdf/README.md")], /upper\/lower case/],
    ["a case collision with SKILL.md", [blob("skills/pdf/skill.md")], /upper\/lower case/],
    ["a file and a folder of one name", [blob("skills/pdf/docs"), blob("skills/pdf/Docs/a.md")], /same name/],
    ["a bad size", [blob("skills/pdf/x", -1)], /can't read/],
  ];
  for (const [what, extra, msg] of cases) {
    it(`refuses ${what} before downloading anything`, async () => {
      const gh = fakeGitHub([acme({ [C1]: evil(extra) })]);
      const err = await installer(gh).install(entry()).catch((e) => e);
      expect(err).toBeInstanceOf(SkillInstallError);
      expect(err.message).toMatch(/^Refused|can't read/);
      expect(err.message).toMatch(msg);
      expect(gh.raws()).toEqual([]);
      expectNothingInstalled();
    });
  }

  it("refuses absolute, UNC and drive paths in a root skill", () => {
    for (const p of ["/etc/passwd", "\\\\server\\share\\x", "C:/x", "c:x", "\\x"]) {
      expect(() => checkTree([{ path: "SKILL.md", mode: "100644", type: "blob", sha: sha1("s"), size: 1 }, blob(p)]), p).toThrow(SkillInstallError);
    }
    expect(relPathProblem("a/b/c.md")).toBeUndefined();
    expect(relPathProblem(".github/x.yml")).toBeUndefined();
  });

  it("allows exactly 200 files", () => {
    const entries = [{ path: "SKILL.md", mode: "100644", type: "blob", sha: sha1("s"), size: 1 }, ...Array.from({ length: 199 }, (_, i) => blob(`f/${i}.md`, 1))];
    expect(checkTree(entries)).toHaveLength(200);
  });

  it("refuses a folder with no SKILL.md, or one whose SKILL.md has no front matter (and cleans staging)", async () => {
    const gh = fakeGitHub([acme({ [C1]: { files: { "skills/pdf/readme.md": "x" } } })]);
    await expect(installer(gh).install(entry())).rejects.toThrow(/no SKILL.md/);
    expectNothingInstalled();
    const gh2 = fakeGitHub([acme({ [C1]: { files: { "skills/pdf/SKILL.md": "# no front matter", "skills/pdf/a.md": "a" } } })]);
    await expect(installer(gh2).install(entry())).rejects.toThrow(/no front matter/);
    expect(gh2.raws()).toHaveLength(1); // stopped after SKILL.md
    expectNothingInstalled();
  });

  it("refuses a body larger than its budget (truncated) and one that doesn't match the tree", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    gh.setOverride((url, req) => (url.endsWith("/reference.md") ? { status: 200, headers: {}, body: new Uint8Array(Math.min(req.maxBytes, 64)), truncated: true } : undefined));
    await expect(installer(gh).install(entry())).rejects.toThrow(/"reference.md" is larger than GitHub's file list said; nothing was installed/);
    expect(gh.calls.find((c) => c.url.endsWith("/reference.md"))!.maxBytes).toBe("ref v1\n".length + 1);
    expectNothingInstalled();

    gh.setOverride((url) => (url.endsWith("/reference.md") ? { status: 200, headers: {}, body: enc.encode("tampered"), truncated: false } : undefined));
    await expect(installer(gh).install(entry())).rejects.toThrow(/didn't match GitHub's file list/);
    expectNothingInstalled();
  });

  it("reads at most the expected size + 1 byte, and never more than the remaining 5 MB budget", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry());
    for (const c of gh.raws()) {
      const rel = decodeURIComponent(c.url.split(`/${C1}/`)[1]);
      expect(c.maxBytes, rel).toBe(enc.encode(v1().files[rel]).length + 1);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    // SKILL.md + one file filling the 5 MB exactly: the big file may read only what's left.
    const md = skillMd("pdf");
    const fill = 5 * 1024 * 1024 - enc.encode(md).length;
    const gh2 = fakeGitHub([acme({ [C1]: { files: { "skills/pdf/SKILL.md": md, "skills/pdf/big.bin": "x".repeat(fill) } } })]);
    gh2.setOverride((url, req) => (url.endsWith("/big.bin") ? { status: 200, headers: {}, body: new Uint8Array(req.maxBytes), truncated: true } : undefined));
    await expect(installer(gh2).install(entry())).rejects.toThrow(/larger than 5 MB in all; nothing was installed/);
    expect(gh2.calls.find((c) => c.url.endsWith("/big.bin"))!.maxBytes).toBe(fill);
    expectNothingInstalled();
  });
});

describe("Review Focus 3: rate limit or network failure mid-install", () => {
  async function withOtherInstalled() {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry({ path: "skills/other", folder: "other" }));
    return { gh, record: fs.readFileSync(recordFile, "utf8"), other: tree(path.join(skillsDir, "other")) };
  }
  const expectUnchanged = (s: { record: string; other: string[] }) => {
    expect(fs.readdirSync(skillsDir)).toEqual(["other"]);
    expect(tree(path.join(skillsDir, "other"))).toEqual(s.other);
    expect(fs.readFileSync(recordFile, "utf8")).toBe(s.record);
  };

  it("a rate limit part-way through the download: staging removed, nothing installed, record unchanged", async () => {
    const s = await withOtherInstalled();
    let n = 0;
    s.gh.setOverride((url) => (url.startsWith("https://raw.githubusercontent.com/") && ++n === 3 ? rateLimited() : undefined));
    const err = await installer(s.gh).install(entry()).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubRateLimitError);
    expect(err.message).toMatch(/limit/);
    expectUnchanged(s);
  });

  it("a network failure part-way through: same", async () => {
    const s = await withOtherInstalled();
    let n = 0;
    s.gh.setOverride((url) => {
      if (url.startsWith("https://raw.githubusercontent.com/") && ++n === 2) throw new Error("connection reset");
      return undefined;
    });
    await expect(installer(s.gh).install(entry())).rejects.toThrow(/Couldn't reach GitHub: connection reset/);
    expectUnchanged(s);
  });

  it("a rate limit while listing: nothing downloaded", async () => {
    const s = await withOtherInstalled();
    s.gh.setOverride((url) => (url.includes("/git/trees/") ? rateLimited() : undefined));
    await expect(installer(s.gh).install(entry())).rejects.toBeInstanceOf(GitHubRateLimitError);
    expectUnchanged(s);
  });

  it("a server error on one file: same", async () => {
    const s = await withOtherInstalled();
    s.gh.setOverride((url) => (url.endsWith("/fill.py") ? { status: 500, headers: {}, body: new Uint8Array(), truncated: false } : undefined));
    await expect(installer(s.gh).install(entry())).rejects.toThrow(/answered 500.*nothing was installed/);
    expectUnchanged(s);
  });

  it("a failure to put the folder in place or save the record: nothing installed", async () => {
    const s = await withOtherInstalled();
    const failFolder = installer(s.gh, { rename: async (a, b) => (path.basename(b) === "pdf" ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : fs.promises.rename(a, b)) });
    await expect(failFolder.install(entry())).rejects.toThrow(/couldn't be put in place \(EBUSY\)/);
    expectUnchanged(s);
    const failRecord = installer(s.gh, { rename: async (a, b) => (b === recordFile ? Promise.reject(Object.assign(new Error("denied"), { code: "EPERM" })) : fs.promises.rename(a, b)) });
    await expect(failRecord.install(entry())).rejects.toThrow(/skills.json couldn't be saved \(EPERM\)/);
    expectUnchanged(s);
  });
});

describe("working folders", () => {
  it("the loader ignores them; stale ones are cleaned on the next change, fresh ones kept", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const stale = `.staging-${(clock - 2 * 60 * 60 * 1000).toString(36)}-00000000`;
    const fresh = `.staging-${(clock - 1000).toString(36)}-11111111`;
    for (const d of [stale, fresh, ".removing-0-22222222-x"]) {
      fs.mkdirSync(path.join(skillsDir, d), { recursive: true });
      fs.writeFileSync(path.join(skillsDir, d, "SKILL.md"), skillMd("half"));
    }
    const loaded = loadSkillsSync({ userDir: skillsDir });
    expect(loaded.skills).toEqual([]);
    expect(loaded.warnings).toEqual([]);
    await installer(gh).install(entry());
    expect(fs.readdirSync(skillsDir).sort()).toEqual([fresh, "pdf"]);
  });

  it("an update interrupted between its two renames is put back", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    await inst.install(entry());
    const old = path.join(skillsDir, `.old-${(clock - 5 * 60 * 1000).toString(36)}-abcdef01-pdf`);
    fs.renameSync(path.join(skillsDir, "pdf"), old);
    const r = await inst.install(entry({ path: "skills/other", folder: "other" }));
    expect(r.warnings.join()).toMatch(/Restored the skill "pdf"/);
    expect(fs.readdirSync(skillsDir).sort()).toEqual(["other", "pdf"]);
  });
});

describe("the record file", () => {
  it("a corrupt skills.json reads as empty and is kept as .bad before being replaced", async () => {
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    fs.writeFileSync(recordFile, "{ not json");
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    expect(inst.installed()).toEqual({});
    expect(inst.recordProblem()).toMatch(/valid JSON/);
    const r = await inst.install(entry());
    expect(r.warnings.join()).toMatch(/kept as skills.json.bad/);
    expect(fs.readFileSync(`${recordFile}.bad`, "utf8")).toBe("{ not json");
    expect(Object.keys(inst.installed())).toEqual(["pdf"]);
    expect(inst.recordProblem()).toBeUndefined();
  });

  it("entries ZeeChat can't read are kept as they are", async () => {
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    fs.writeFileSync(recordFile, JSON.stringify({ version: 1, skills: { weird: { source: 5 } } }));
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    await inst.install(entry());
    expect(JSON.parse(fs.readFileSync(recordFile, "utf8")).skills.weird).toEqual({ source: 5 });
    expect(Object.keys(inst.installed())).toEqual(["pdf"]);
  });
});

describe("update", () => {
  async function installedV1() {
    const repo = acme({ [C1]: v1() });
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    await inst.install(entry());
    repo.commits[C2] = v2();
    repo.refs.main = C2;
    return { repo, gh, inst };
  }

  it("plans added/removed/changed files and local edits, then replaces the folder", async () => {
    const { inst } = await installedV1();
    const dir = path.join(skillsDir, "pdf");
    fs.writeFileSync(path.join(dir, "reference.md"), "my notes\n");
    fs.writeFileSync(path.join(dir, "mine.md"), "mine\n");
    const recordBefore = fs.readFileSync(recordFile, "utf8");
    const plan = await inst.planUpdate("PDF");
    expect(plan).toMatchObject({
      name: "pdf",
      fromCommit: C1,
      added: ["new.md"],
      removed: ["old.md"],
      changed: ["scripts/fill.py"],
      local: [
        { path: "mine.md", change: "added" },
        { path: "reference.md", change: "edited" },
      ],
      upToDate: false,
    });
    expect(plan.target.commit).toBe(C2);
    // Planning writes nothing.
    expect(fs.readFileSync(recordFile, "utf8")).toBe(recordBefore);
    expect(fs.readFileSync(path.join(dir, "reference.md"), "utf8")).toBe("my notes\n");

    clock += 1000;
    const r = await inst.applyUpdate(plan);
    expect(tree(dir)).toEqual(["SKILL.md", "new.md", "reference.md", "scripts/", "scripts/fill.py"]);
    expect(fs.readFileSync(path.join(dir, "reference.md"), "utf8")).toBe("ref v1\n");
    expect(fs.readFileSync(path.join(dir, "scripts", "fill.py"), "utf8")).toBe("print('fill v2')\n");
    expect(r.record.commit).toBe(C2);
    expect(inst.installed().pdf.files["new.md"]).toBe(sha256("new\n"));
    expect(inst.installed().pdf.installedAt).toBe(new Date(clock).toISOString());
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("says up to date when nothing changed", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    await inst.install(entry());
    const plan = await inst.planUpdate("pdf");
    expect(plan).toMatchObject({ upToDate: true, added: [], removed: [], changed: [], local: [] });
  });

  it("rolls back when the new folder can't be put in place", async () => {
    const { gh } = await installedV1();
    const before = tree(path.join(skillsDir, "pdf"));
    const record = fs.readFileSync(recordFile, "utf8");
    const inst = installer(gh, { rename: async (a, b) => (path.basename(a).startsWith(".staging-") ? Promise.reject(Object.assign(new Error("x"), { code: "EPERM" })) : fs.promises.rename(a, b)) });
    const plan = await inst.planUpdate("pdf");
    await expect(inst.applyUpdate(plan)).rejects.toThrow(/"pdf" is unchanged/);
    expect(tree(path.join(skillsDir, "pdf"))).toEqual(before);
    expect(fs.readFileSync(path.join(skillsDir, "pdf", "scripts", "fill.py"), "utf8")).toBe("print('fill')\n");
    expect(fs.readFileSync(recordFile, "utf8")).toBe(record);
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("rolls back when the record can't be saved", async () => {
    const { gh } = await installedV1();
    const before = tree(path.join(skillsDir, "pdf"));
    const record = fs.readFileSync(recordFile, "utf8");
    const inst = installer(gh, { rename: async (a, b) => (b === recordFile ? Promise.reject(Object.assign(new Error("x"), { code: "EPERM" })) : fs.promises.rename(a, b)) });
    await expect(inst.applyUpdate(await inst.planUpdate("pdf"))).rejects.toThrow(/couldn't be saved/);
    expect(tree(path.join(skillsDir, "pdf"))).toEqual(before);
    expect(fs.readFileSync(recordFile, "utf8")).toBe(record);
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("a rate limit during the update's download leaves the old version and record", async () => {
    const { gh, inst } = await installedV1();
    const before = tree(path.join(skillsDir, "pdf"));
    const record = fs.readFileSync(recordFile, "utf8");
    const plan = await inst.planUpdate("pdf");
    let n = 0;
    gh.setOverride((url) => (url.startsWith("https://raw.githubusercontent.com/") && ++n === 2 ? rateLimited() : undefined));
    await expect(inst.applyUpdate(plan)).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(tree(path.join(skillsDir, "pdf"))).toEqual(before);
    expect(fs.readFileSync(recordFile, "utf8")).toBe(record);
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("refuses a stale plan, a tampered plan, and a skill not installed from GitHub", async () => {
    const { inst } = await installedV1();
    const plan = await inst.planUpdate("pdf");
    await inst.applyUpdate(plan);
    await expect(inst.applyUpdate(plan)).rejects.toThrow(/changed since/);
    const fresh = await inst.planUpdate("pdf");
    await expect(inst.applyUpdate({ ...fresh, files: [...fresh.files, { path: "../x", sha: sha1("x"), size: 1 }] })).rejects.toThrow(/'\.\.'/);
    await expect(inst.applyUpdate({ ...fresh, target: { ...fresh.target, path: "skills/other" } as InstallTarget })).rejects.toThrow(/isn't valid/);
    fs.mkdirSync(path.join(skillsDir, "mine"));
    await expect(inst.planUpdate("mine")).rejects.toThrow(/wasn't installed from GitHub/);
  });

  it("follows the ref a link named", async () => {
    const repo = acme({ [C1]: v1() }, { main: C1, "release/1": C1 });
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    const r = await inst.install("https://github.com/acme/tools/tree/release/1/skills/pdf");
    expect(r.record.ref).toBe("release/1");
    repo.commits[C2] = v2();
    repo.refs["release/1"] = C2;
    expect((await inst.planUpdate("pdf")).target.commit).toBe(C2);
  });
});

describe("remove", () => {
  it("removes the folder and its record entry, keeping others", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    await inst.install(entry());
    await inst.install(entry({ path: "skills/other", folder: "other" }));
    await inst.remove("PDF");
    expect(fs.readdirSync(skillsDir)).toEqual(["other"]);
    expect(Object.keys(inst.installed())).toEqual(["other"]);
  });

  it("removes a skill made by hand (no record), a record whose folder is gone, and refuses odd names", async () => {
    const gh = fakeGitHub([]);
    const inst = installer(gh);
    fs.mkdirSync(path.join(skillsDir, "mine"), { recursive: true });
    await inst.remove("mine");
    expect(fs.readdirSync(skillsDir)).toEqual([]);
    expect(fs.existsSync(recordFile)).toBe(false);
    await expect(inst.remove("mine")).rejects.toThrow(/no skill named/);
    await expect(inst.remove("../data")).rejects.toThrow(/no skill named/);
    await expect(inst.remove("C:\\x")).rejects.toThrow(/no skill named/);
    expect(fs.existsSync(dataDir)).toBe(true);
  });

  it("a folder that can't be moved stays loaded and recorded", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry());
    const inst = installer(gh, { rename: async () => Promise.reject(Object.assign(new Error("x"), { code: "EBUSY" })) });
    await expect(inst.remove("pdf")).rejects.toThrow(/couldn't be removed \(EBUSY\)/);
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
    expect(Object.keys(inst.installed())).toEqual(["pdf"]);
  });
});

describe("GitHub links", () => {
  it("parses tree, blob and repository links strictly", () => {
    expect(parseSkillLink("https://github.com/acme/tools/tree/main/skills/pdf")).toEqual({ owner: "acme", repo: "tools", rest: ["main", "skills", "pdf"], noRef: false });
    expect(parseSkillLink("https://github.com/acme/tools/blob/main/skills/pdf/SKILL.md?plain=1#L3")).toEqual({ owner: "acme", repo: "tools", rest: ["main", "skills", "pdf"], noRef: false });
    expect(parseSkillLink("https://github.com/acme/tools/")).toEqual({ owner: "acme", repo: "tools", rest: [], noRef: true });
    expect(parseSkillLink("https://www.github.com/acme/tools.git")).toEqual({ owner: "acme", repo: "tools", rest: [], noRef: true });
    for (const bad of [
      "http://github.com/acme/tools/tree/main/x",
      "https://gist.github.com/acme/tools/tree/main/x",
      "https://github.com.evil.com/acme/tools/tree/main/x",
      "https://user:pw@github.com/acme/tools/tree/main/x",
      "https://github.com:8443/acme/tools/tree/main/x",
      "https://github.com/acme/tools/blob/main/skills/pdf/README.md",
      "https://github.com/acme/tools/issues/1",
      "https://github.com/acme/tools/tree/main/skills/%2E%2E/x",
      "https://github.com/acme/tools/tree/main/skills/../x",
      "https://github.com/acme/tools/tree/main/./x",
      "https://github.com/acme/tools/tree/main/a%2Fb",
      "https://github.com/acme/tools/tree/main/a%5Cb",
      "https://github.com/acme/tools/tree",
      "https://github.com/-acme/tools",
      "https://github.com/acme",
      "github.com/acme/tools",
      "https://github.com/acme/tools/tree/main/a b",
    ]) {
      expect(parseSkillLink(bad), bad).toHaveProperty("error");
    }
  });

  it("resolves a one-segment ref in one call, a ref with '/' by trying the shortest first", async () => {
    const repo = acme({ [C1]: v1() }, { main: C1, "feature/x": C1 });
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    const t = await inst.resolveLink("https://github.com/acme/tools/tree/main/skills/pdf");
    expect(t).toMatchObject({ owner: "acme", repo: "tools", path: "skills/pdf", commit: C1, folder: "pdf", badge: "community", ref: "main" });
    expect(gh.calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/acme/tools/commits/main"]);
    gh.calls.length = 0;
    const t2 = await inst.resolveLink("https://github.com/acme/tools/tree/feature/x/skills/pdf");
    expect(t2).toMatchObject({ path: "skills/pdf", ref: "feature/x" });
    expect(gh.calls).toHaveLength(2);
    gh.calls.length = 0;
    await expect(inst.resolveLink("https://github.com/acme/tools/tree/nope/a/b/c/d")).rejects.toThrow(/No branch or tag/);
    expect(gh.calls).toHaveLength(3);
    gh.calls.length = 0;
    const t3 = await inst.resolveLink(`https://github.com/acme/tools/tree/${C1}/skills/pdf`);
    expect(t3).toMatchObject({ commit: C1, path: "skills/pdf" });
    expect(t3.ref).toBeUndefined();
    expect(gh.calls).toEqual([]);
  });

  it("installs from a link, a blob link and a repository link (official only for anthropics/skills)", async () => {
    const root1: FakeRepo = { owner: "anthropics", repo: "skills", defaultBranch: "main", refs: { main: C1 }, commits: { [C1]: { files: { "skills/xlsx/SKILL.md": skillMd("xlsx") } } } };
    const single: FakeRepo = { owner: "solo", repo: "my-skill", defaultBranch: "trunk", refs: { trunk: C2 }, commits: { [C2]: { files: { "SKILL.md": skillMd("my-skill"), "a.md": "a" } } } };
    const gh = fakeGitHub([acme({ [C1]: v1() }), root1, single]);
    const inst = installer(gh);
    expect((await inst.install("https://github.com/acme/tools/blob/main/skills/pdf/SKILL.md")).record.badge).toBe("community");
    expect((await inst.install("https://github.com/anthropics/skills/tree/main/skills/xlsx")).record.badge).toBe("official");
    const r = await inst.install("https://github.com/solo/my-skill");
    expect(r).toMatchObject({ name: "my-skill", record: { commit: C2, path: "" } });
    expect(fs.readdirSync(skillsDir).sort()).toEqual(["my-skill", "pdf", "xlsx"]);
    await expect(inst.install("https://github.com/acme/tools/tree/main/skills/missing")).rejects.toThrow(/has no folder/);
  });

  it("a sha link to anthropics/skills is official only when GitHub's compare says identical or behind the default branch", async () => {
    const repo: FakeRepo = { owner: "anthropics", repo: "skills", defaultBranch: "main", refs: { main: C1 }, commits: { [C2]: { files: { "skills/xlsx/SKILL.md": skillMd("xlsx") } } } };
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    const compare = `https://api.github.com/repos/anthropics/skills/compare/main...${C2}?per_page=1`;
    const link = `https://github.com/anthropics/skills/tree/${C2}/skills/xlsx`;
    const cases: [GitHubResponse, "official" | "community"][] = [
      [json({ status: "identical" }), "official"],
      [json({ status: "behind" }), "official"],
      [json({ status: "diverged" }), "community"],
      [json({ status: "ahead" }), "community"],
      [notFound(), "community"],
    ];
    for (const [answer, badge] of cases) {
      gh.calls.length = 0;
      gh.setOverride((url) => (url.startsWith("https://api.github.com/repos/anthropics/skills/compare/") ? answer : undefined));
      const t = await inst.resolveLink(link);
      expect(t.badge, JSON.stringify(answer.status)).toBe(badge);
      expect(gh.calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/anthropics/skills", compare]);
    }
    // The installed record keeps "community" (a target handed back is never upgraded).
    gh.setOverride((url) => (url.startsWith("https://api.github.com/repos/anthropics/skills/compare/") ? json({ status: "diverged" }) : undefined));
    expect((await inst.install(link)).record.badge).toBe("community");
    expect((await inst.preview(await inst.resolveLink(link))).target.badge).toBe("community");
  });

  it("any ref link to anthropics/skills (pull/N/head, a short sha) is official only on a compare of identical/behind; the default branch needs no compare", async () => {
    const files = { "skills/xlsx/SKILL.md": skillMd("xlsx") };
    const repo: FakeRepo = { owner: "anthropics", repo: "skills", defaultBranch: "main", refs: { main: C1, "pull/123/head": C2, abc1234: C2 }, commits: { [C1]: { files }, [C2]: { files } } };
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    const compares = () => gh.calls.filter((c) => c.url.includes("/compare/")).map((c) => c.url);
    let answer: GitHubResponse = json({ status: "diverged" });
    gh.setOverride((url) => (url.includes("/compare/") ? answer : undefined));
    const cases: [string, GitHubResponse, "official" | "community"][] = [
      ["pull/123/head", json({ status: "diverged" }), "community"],
      ["pull/123/head", json({ status: "ahead" }), "community"],
      ["abc1234", json({ status: "ahead" }), "community"],
      ["abc1234", notFound(), "community"],
      ["abc1234", json({ status: "identical" }), "official"],
      ["abc1234", json({ status: "behind" }), "official"],
    ];
    for (const [ref, a, badge] of cases) {
      gh.calls.length = 0;
      answer = a;
      const t = await inst.resolveLink(`https://github.com/anthropics/skills/tree/${ref}/skills/xlsx`);
      expect(t.badge, `${ref} ${a.status}`).toBe(badge);
      expect(compares()).toEqual([`https://api.github.com/repos/anthropics/skills/compare/main...${C2}?per_page=1`]);
    }
    gh.calls.length = 0;
    const main = await inst.resolveLink("https://github.com/anthropics/skills/tree/main/skills/xlsx");
    expect(main.badge).toBe("official");
    expect(compares()).toEqual([]);

    // An update that follows a recorded non-default ref is checked the same way.
    answer = json({ status: "identical" });
    await inst.install(`https://github.com/anthropics/skills/tree/abc1234/skills/xlsx`);
    expect(inst.installed().xlsx.badge).toBe("official");
    repo.refs.abc1234 = C1;
    answer = json({ status: "diverged" });
    gh.calls.length = 0;
    const plan = await inst.planUpdate("xlsx");
    expect(plan.target.badge).toBe("community");
    expect(compares()).toEqual([`https://api.github.com/repos/anthropics/skills/compare/main...${C1}?per_page=1`]);
  });
});

describe("preview", () => {
  it("returns SKILL.md at the pinned commit, the checked file list and the total size; writes nothing", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const p = await installer(gh).preview(entry());
    expect(p.skillMd).toBe(skillMd("pdf"));
    expect(p.files.map((f) => f.path)).toEqual(["SKILL.md", "old.md", "reference.md", "scripts/fill.py"]);
    const sizes = Object.entries(v1().files).filter(([k]) => k.startsWith("skills/pdf/")).reduce((n, [, b]) => n + enc.encode(b).length, 0);
    expect(p.totalBytes).toBe(sizes);
    expect(p.target).toMatchObject({ owner: "acme", repo: "tools", path: "skills/pdf", commit: C1, folder: "pdf" });
    // Only SKILL.md was read, at the pinned commit, capped at its size + 1.
    expect(gh.raws().map((c) => c.url)).toEqual([`https://raw.githubusercontent.com/acme/tools/${C1}/skills/pdf/SKILL.md`]);
    expect(gh.raws()[0].maxBytes).toBe(enc.encode(skillMd("pdf")).length + 1);
    expectNothingInstalled();
  });

  it("refuses like an install (unsafe tree) and when SKILL.md doesn't match the tree", async () => {
    const evil: FakeCommit = { files: { "skills/pdf/SKILL.md": skillMd("pdf") }, extra: [{ path: "skills/pdf/link", mode: "120000", type: "blob", sha: sha1("l"), size: 3 }] };
    const err = await installer(fakeGitHub([acme({ [C1]: evil })])).preview(entry()).catch((e) => e);
    expect(err).toBeInstanceOf(SkillInstallError);
    expect(err.message).toMatch(/symbolic link/);
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    gh.setOverride((url) => (url.endsWith("/SKILL.md") && url.startsWith("https://raw.") ? { status: 200, headers: {}, body: enc.encode(skillMd("pdX")), truncated: false } : undefined));
    const err2 = await installer(gh).preview(entry()).catch((e) => e);
    expect(err2).toBeInstanceOf(SkillInstallError);
    expect(err2.message).toMatch(/didn't match/);
    expectNothingInstalled();
  });

  it("an oversized SKILL.md gets a size-specific message (by the tree's size, or a body larger than listed)", async () => {
    const big: FakeCommit = { files: { "skills/pdf/SKILL.md": skillMd("pdf", `x: ${"a".repeat(256 * 1024)}\n`) } };
    const gh = fakeGitHub([acme({ [C1]: big })]);
    const err = await installer(gh).preview(entry()).catch((e) => e);
    expect(err).toBeInstanceOf(SkillInstallError);
    expect(err.message).toBe("Refused: SKILL.md is larger than 256 KB.");
    expect(gh.raws()).toEqual([]);
    const gh2 = fakeGitHub([acme({ [C1]: v1() })]);
    gh2.setOverride((url, req) => (url.endsWith("/pdf/SKILL.md") && url.startsWith("https://raw.") ? { status: 200, headers: {}, body: new Uint8Array(req.maxBytes), truncated: true } : undefined));
    const err2 = await installer(gh2).preview(entry()).catch((e) => e);
    expect(err2.message).toBe("SKILL.md is larger than GitHub's file list said.");
  });
});

describe("the token", () => {
  it("goes to api.github.com only, never to raw or codeload", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const t: GitHubTransport = async (url, req) => {
      seen.push({ url, headers: req.headers });
      return { status: 200, headers: {}, body: new Uint8Array(), truncated: false };
    };
    const gh = new GitHubClient({ transport: t, token: "ghp_SECRET" });
    await gh.get("https://api.github.com/repos/a/b", { maxBytes: 10 });
    await gh.get("https://raw.githubusercontent.com/a/b/c/d", { maxBytes: 10, headers: { authorization: "Bearer sneaky" } });
    await gh.get("https://codeload.github.com/a/b/zip/c", { maxBytes: 10 });
    expect(seen[0].headers.Authorization).toBe("Bearer ghp_SECRET");
    for (const s of seen.slice(1)) expect(Object.keys(s.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  it("an install with a token sends it to the API calls only", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh, { token: "ghp_SECRET" }).install(entry());
    for (const c of gh.calls) expect(c.headers.Authorization).toBe(c.url.startsWith("https://api.github.com/") ? "Bearer ghp_SECRET" : undefined);
    expect(fs.readFileSync(recordFile, "utf8")).not.toContain("SECRET");
  });
});

// ---- fix round 1: double faults, prototype keys, record states, refs ----

const busy = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
const base = (p: string) => path.basename(p);

describe("double faults during an update", () => {
  async function v1ThenV2() {
    const repo = acme({ [C1]: v1() });
    const gh = fakeGitHub([repo]);
    await installer(gh).install(entry());
    repo.commits[C2] = v2();
    repo.refs.main = C2;
    const before = tree(path.join(skillsDir, "pdf"));
    const record = fs.readFileSync(recordFile, "utf8");
    return { gh, before, record };
  }
  const final = () => path.join(skillsDir, "pdf");
  const isRecord = (b: string) => b === recordFile;
  const finalToAway = (a: string, b: string) => a === final() && base(b).startsWith(".removing-");
  const oldToFinal = (a: string, b: string) => base(a).startsWith(".old-") && b === final();
  const awayToFinal = (a: string, b: string) => base(a).startsWith(".removing-") && b === final();
  /** A rename seam failing when `fail` says so; the record's rename fails `recordFailures` times, then works. */
  function seam(fail: (a: string, b: string) => boolean, recordFailures = Infinity) {
    let n = 0;
    return async (a: string, b: string) => {
      if (isRecord(b) && n++ < recordFailures) return busy();
      if (fail(a, b)) return busy();
      return fs.promises.rename(a, b);
    };
  }
  const olds = () => fs.readdirSync(skillsDir).filter((n) => n.startsWith(".old-"));
  async function laterChange(gh: ReturnType<typeof fakeGitHub>) {
    clock += 2 * 60 * 1000;
    return installer(gh).install(entry({ path: "skills/other", folder: "other" }));
  }

  it("record fails and the new folder can't be moved away: the record is retried", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh, { rename: seam(finalToAway, 1) });
    const r = await inst.applyUpdate(await inst.planUpdate("pdf"));
    expect(r.warnings.join()).toMatch(/second try/);
    expect(r.record.commit).toBe(C2);
    expect(inst.installed().pdf.commit).toBe(C2);
    expect(fs.readFileSync(path.join(final(), "new.md"), "utf8")).toBe("new\n");
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("record keeps failing and the new folder can't be moved away: accurate message, backup kept, then restored", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh, { rename: seam(finalToAway) });
    const err = await inst.applyUpdate(await inst.planUpdate("pdf")).catch((e) => e);
    expect(err.message).toMatch(/is in place but skills.json couldn't be saved \(EBUSY\); the previous version is kept/);
    expect(err.message).not.toMatch(/nothing was changed|unchanged/);
    expect(fs.readFileSync(recordFile, "utf8")).toBe(s.record);
    expect(olds()).toHaveLength(1);
    // A change right after leaves the backup alone (it may be another update in progress)...
    await installer(s.gh).install(entry({ path: "skills/other", folder: "other" }));
    expect(olds()).toHaveLength(1);
    await installer(s.gh).remove("other");
    // ...a later one puts the previous version back, since the record matches it.
    const r = await laterChange(s.gh);
    expect(r.warnings.join()).toMatch(/Restored the previous "pdf"/);
    expect(tree(final())).toEqual(s.before);
    expect(fs.readFileSync(path.join(final(), "scripts", "fill.py"), "utf8")).toBe("print('fill')\n");
    expect(fs.readdirSync(skillsDir).sort()).toEqual(["other", "pdf"]);
  });

  it("record fails and the old folder can't be put back: the new one returns and the record is retried", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh, { rename: seam(oldToFinal, 1) });
    const r = await inst.applyUpdate(await inst.planUpdate("pdf"));
    expect(r.record.commit).toBe(C2);
    expect(fs.readFileSync(path.join(final(), "new.md"), "utf8")).toBe("new\n");
    expect(fs.readdirSync(skillsDir)).toEqual(["pdf"]);
  });

  it("record keeps failing and the old folder can't be put back: the new version is kept live, never deleted", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh, { rename: seam(oldToFinal) });
    await expect(inst.applyUpdate(await inst.planUpdate("pdf"))).rejects.toThrow(/is in place but skills.json couldn't be saved/);
    expect(fs.readFileSync(path.join(final(), "new.md"), "utf8")).toBe("new\n");
    expect(olds()).toHaveLength(1);
    await laterChange(s.gh);
    expect(tree(final())).toEqual(s.before);
  });

  it("record fails and neither folder can be put in place: the backup is restored by the next change", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh, { rename: seam((a, b) => oldToFinal(a, b) || awayToFinal(a, b)) });
    await expect(inst.applyUpdate(await inst.planUpdate("pdf"))).rejects.toThrow(/couldn't be put back yet; the previous version will be restored/);
    expect(fs.existsSync(final())).toBe(false);
    expect(olds()).toHaveLength(1);
    const r = await laterChange(s.gh);
    expect(r.warnings.join()).toMatch(/Restored the skill "pdf"/);
    expect(tree(final())).toEqual(s.before);
    expect(installer(s.gh).installed().pdf.commit).toBe(C1);
  });

  it("a backup is deleted only once the record matches the live folder", async () => {
    const s = await v1ThenV2();
    const inst = installer(s.gh);
    await inst.applyUpdate(await inst.planUpdate("pdf"));
    // A stray backup while the record matches the live folder: deleted.
    const stray = path.join(skillsDir, `.old-${(clock - 10 * 60 * 1000).toString(36)}-0badc0de-pdf`);
    fs.mkdirSync(stray);
    fs.writeFileSync(path.join(stray, "SKILL.md"), skillMd("pdf"));
    await laterChange(s.gh);
    expect(fs.existsSync(stray)).toBe(false);
    // The user edited the live folder and the backup matches nothing: kept.
    fs.writeFileSync(path.join(final(), "new.md"), "edited\n");
    fs.mkdirSync(stray);
    fs.writeFileSync(path.join(stray, "SKILL.md"), "x");
    await installer(s.gh).remove("other");
    expect(fs.existsSync(stray)).toBe(true);
    expect(fs.readFileSync(path.join(final(), "new.md"), "utf8")).toBe("edited\n");
  });
});

describe("double faults during install and remove", () => {
  it("install: record fails and the folder can't be taken back: the whole folder stays, accurate message", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh, { rename: async (a, b) => (b === recordFile || (base(a) === "pdf" && base(b).startsWith(".removing-")) ? busy() : fs.promises.rename(a, b)) });
    const err = await inst.install(entry()).catch((e) => e);
    expect(err.message).toMatch(/"pdf" is in place, but skills.json couldn't be saved \(EBUSY\)/);
    expect(tree(path.join(skillsDir, "pdf"))).toEqual(["SKILL.md", "old.md", "reference.md", "scripts/", "scripts/fill.py"]);
    expect(loadSkillsSync({ userDir: skillsDir }).skills.map((s) => s.name)).toEqual(["pdf"]);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  it("remove: the folder goes but the record can't be saved: says so; removing again clears it", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry());
    const inst = installer(gh, { rename: async (a, b) => (b === recordFile ? busy() : fs.promises.rename(a, b)) });
    await expect(inst.remove("pdf")).rejects.toThrow(/"pdf" was removed, but skills.json couldn't be updated \(EBUSY\); it is still listed there until you remove "pdf" again/);
    expect(fs.readdirSync(skillsDir)).toEqual([]);
    expect(Object.keys(inst.installed())).toEqual(["pdf"]);
    await installer(gh).remove("pdf");
    expect(Object.keys(installer(gh).installed())).toEqual([]);
  });
});

describe("prototype-like names", () => {
  const ctor: string = "constructor";
  it("a skill named constructor with files named toString and __proto__", async () => {
    const repo = acme({
      [C1]: { files: { "skills/constructor/SKILL.md": skillMd("constructor"), "skills/constructor/toString": "t\n", "skills/constructor/__proto__": "p\n", "skills/constructor/hasOwnProperty.md": "h\n" } },
    });
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    expect(inst.installed()[ctor]).toBeUndefined();
    await expect(inst.planUpdate("constructor")).rejects.toThrow(/wasn't installed from GitHub/);
    await expect(inst.remove("toString")).rejects.toThrow(/no skill named/);
    const r = await inst.install(entry({ path: "skills/constructor", folder: "constructor" }));
    expect(Object.keys(r.record.files).sort()).toEqual(["SKILL.md", "__proto__", "hasOwnProperty.md", "toString"]);
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")).skills.constructor;
    expect(Object.keys(rec.files)).toContain("__proto__");
    expect(Object.keys(inst.installed())).toEqual(["constructor"]);
    expect(Object.keys(inst.installed()[ctor].files)).toContain("__proto__");
    const plan = await inst.planUpdate("constructor");
    expect(plan).toMatchObject({ upToDate: true, added: [], local: [] });
    await inst.remove("constructor");
    expect(fs.readdirSync(skillsDir)).toEqual([]);
  });
});

describe("skills.json states", () => {
  const write = (text: string) => {
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    fs.writeFileSync(recordFile, text);
  };

  it("another version: changes are refused before downloading; the file is never replaced", async () => {
    const text = JSON.stringify({ version: 2, skills: { x: {} } });
    write(text);
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const inst = installer(gh);
    expect(inst.installed()).toEqual({});
    expect(inst.recordProblem()).toMatch(/version 1/);
    await expect(inst.install(entry())).rejects.toThrow(/skills.json isn't a version 1 skills record.*nothing was changed/);
    fs.mkdirSync(path.join(skillsDir, "mine"), { recursive: true });
    await expect(inst.remove("mine")).rejects.toThrow(/nothing was changed/);
    expect(fs.existsSync(path.join(skillsDir, "mine"))).toBe(true);
    expect(gh.calls).toEqual([]);
    expect(fs.readFileSync(recordFile, "utf8")).toBe(text);
    expect(fs.existsSync(`${recordFile}.bad`)).toBe(false);
  });

  it("a folder in its place (can't be read): refused", async () => {
    fs.mkdirSync(recordFile, { recursive: true });
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await expect(installer(gh).install(entry())).rejects.toThrow(/skills.json is not a file; nothing was changed/);
    expect(fs.statSync(recordFile).isDirectory()).toBe(true);
  });

  it("JSON that isn't an object is set aside as .bad", async () => {
    write("[1,2]");
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    const r = await installer(gh).install(entry());
    expect(r.warnings.join()).toMatch(/skills.json.bad/);
    expect(fs.readFileSync(`${recordFile}.bad`, "utf8")).toBe("[1,2]");
  });

  it("an entry with an invalid ref is unreadable (kept as is, never followed elsewhere)", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry());
    const data = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    data.skills.pdf.ref = "a/../b";
    write(JSON.stringify(data));
    expect(installer(gh).installed().pdf).toBeUndefined();
  });
});

describe("refs", () => {
  it("validRef refuses empty, '.' and '..' parts", () => {
    for (const ok of ["main", "release/1.2", "feature/x-y_z"]) expect(validRef(ok), ok).toBe(true);
    for (const bad of ["", ".", "..", "a/../b", "a/./b", "a//b", "/a", "a/", "a b", "a:b", 5]) expect(validRef(bad), String(bad)).toBe(false);
  });

  it("an update whose branch or tag is gone says so (no fallback to the default branch)", async () => {
    const repo = acme({ [C1]: v1() }, { main: C1, "release/1": C1 });
    const gh = fakeGitHub([repo]);
    const inst = installer(gh);
    await inst.install("https://github.com/acme/tools/tree/release/1/skills/pdf");
    delete repo.refs["release/1"];
    gh.calls.length = 0;
    await expect(inst.planUpdate("pdf")).rejects.toThrow(/The branch or tag "release\/1" is gone from acme\/tools/);
    expect(gh.calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/acme/tools/commits/release/1"]);
  });
});

// ---- fix round 2: backups never bring back a removed or partial skill ----

describe("backups after a double fault", () => {
  const final = () => path.join(skillsDir, "pdf");
  const olds = () => fs.readdirSync(skillsDir).filter((n) => n.startsWith(".old-"));
  const failRecordAndMoveAway = async (a: string, b: string) =>
    b === recordFile || (a === final() && base(b).startsWith(".removing-")) ? busy() : fs.promises.rename(a, b);
  async function doubleFault() {
    const repo = acme({ [C1]: v1() });
    const gh = fakeGitHub([repo]);
    await installer(gh).install(entry());
    repo.commits[C2] = v2();
    repo.refs.main = C2;
    const inst = installer(gh, { rename: failRecordAndMoveAway });
    await expect(inst.applyUpdate(await inst.planUpdate("pdf"))).rejects.toThrow(/previous version is kept/);
    expect(olds()).toHaveLength(1);
    return gh;
  }
  const later = (gh: ReturnType<typeof fakeGitHub>) => {
    clock += 2 * 60 * 1000;
    return installer(gh).install(entry({ path: "skills/other", folder: "other" }));
  };

  it("removing the skill also removes its backup, so it never comes back", async () => {
    const gh = await doubleFault();
    await installer(gh).remove("pdf");
    expect(fs.readdirSync(skillsDir)).toEqual([]);
    expect(installer(gh).installed()).toEqual({});
    await later(gh);
    expect(fs.readdirSync(skillsDir)).toEqual(["other"]);
  });

  it("remove whose record can't be saved keeps the backup (the record still lists the skill); removing again clears both", async () => {
    const gh = await doubleFault();
    const inst = installer(gh, { rename: async (a, b) => (b === recordFile ? busy() : fs.promises.rename(a, b)) });
    await expect(inst.remove("pdf")).rejects.toThrow(/was removed, but skills.json couldn't be updated/);
    expect(olds()).toHaveLength(1);
    expect(Object.keys(inst.installed())).toEqual(["pdf"]);
    clock += 2 * 60 * 1000;
    await installer(gh).remove("pdf");
    expect(fs.readdirSync(skillsDir)).toEqual([]);
    expect(installer(gh).installed()).toEqual({});
  });

  it("while skills.json is corrupt (records unknown) a backup is never deleted", async () => {
    const gh = await doubleFault();
    fs.rmSync(final(), { recursive: true });
    fs.writeFileSync(recordFile, "{ not json");
    const r = await later(gh);
    expect(r.warnings.join()).toMatch(/skills.json couldn't be read/);
    expect(olds()).toHaveLength(1);
  });

  it("a backup with no record isn't restored (deleted instead)", async () => {
    const gh = await doubleFault();
    // The skill went some other way (folder and record) while its backup stayed.
    fs.rmSync(final(), { recursive: true });
    fs.writeFileSync(recordFile, JSON.stringify({ version: 1, skills: {} }));
    await later(gh);
    expect(fs.readdirSync(skillsDir)).toEqual(["other"]);
  });

  it("a partly deleted backup isn't restored (deleted instead)", async () => {
    const gh = fakeGitHub([acme({ [C1]: v1() })]);
    await installer(gh).install(entry());
    const old = path.join(skillsDir, `.old-${(clock - 5 * 60 * 1000).toString(36)}-abcdef01-pdf`);
    fs.renameSync(final(), old);
    fs.rmSync(path.join(old, "scripts"), { recursive: true });
    const r = await later(gh);
    expect(r.warnings.join()).not.toMatch(/Restored/);
    expect(fs.readdirSync(skillsDir)).toEqual(["other"]);
    expect(loadSkillsSync({ userDir: skillsDir }).skills.map((s) => s.name)).toEqual(["other"]);
  });

  it("an update of a recorded skill whose folder was missing doesn't claim a previous version is kept", async () => {
    const repo = acme({ [C1]: v1() });
    const gh = fakeGitHub([repo]);
    await installer(gh).install(entry());
    fs.rmSync(final(), { recursive: true });
    repo.commits[C2] = v2();
    repo.refs.main = C2;
    const inst = installer(gh, { rename: failRecordAndMoveAway });
    const err = await inst.applyUpdate(await inst.planUpdate("pdf")).catch((e) => e);
    expect(err.message).toMatch(/is in place but skills.json couldn't be saved \(EBUSY\); it still lists the earlier version/);
    expect(err.message).not.toMatch(/previous version is kept/);
    expect(fs.readFileSync(path.join(final(), "new.md"), "utf8")).toBe("new\n");
    expect(olds()).toEqual([]);
  });
});
