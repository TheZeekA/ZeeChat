import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitHubClient, rateLimitMessage, type GitHubRequest, type GitHubResponse, type GitHubTransport } from "./github";
import { DEFAULT_SOURCES, entryFromSkillFile, INDEX_VERSION, parseSourceSpec, parseTags, resolveSources, SkillIndex, skillsIndexPath, type SourceSpec } from "./index";
import { loadSettings } from "../settings/load";

// ---- a recorded-shape fake of GitHub (no network) ----

interface FakeRepo {
  owner: string;
  repo: string;
  branch: string;
  commit: string;
  /** GitHub's `license.spdx_id`, or null for none. */
  licence: string | null;
  files: Record<string, string>;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const commitOf = (n: number) => n.toString(16).padStart(40, "a");
const enc = new TextEncoder();
const json = (v: unknown, status = 200): GitHubResponse => ({ status, headers: { "content-type": "application/json" }, body: enc.encode(JSON.stringify(v)), truncated: false });

interface Call {
  url: string;
  headers: Record<string, string>;
  maxBytes: number;
}

function fakeGitHub(repos: FakeRepo[]) {
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  /** Return a response (or throw) to replace the normal answer for a URL. */
  let override: ((url: string, n: number) => GitHubResponse | undefined) | undefined;
  const transport: GitHubTransport = async (url: string, req: GitHubRequest) => {
    calls.push({ url, headers: req.headers, maxBytes: req.maxBytes });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 1));
      const o = override?.(url, calls.length);
      if (o) return o;
      for (const r of repos) {
        const api = `https://api.github.com/repos/${r.owner}/${r.repo}`;
        if (url === api) return json({ full_name: `${r.owner}/${r.repo}`, default_branch: r.branch, license: r.licence ? { spdx_id: r.licence } : null });
        if (url === `${api}/commits/${r.branch}`) return { status: 200, headers: {}, body: enc.encode(r.commit), truncated: false };
        if (url === `${api}/git/trees/${r.commit}?recursive=1`)
          return json({ sha: "t", truncated: false, tree: Object.entries(r.files).map(([p, c]) => ({ path: p, type: "blob", sha: sha1(c), mode: "100644" })) });
        const rawBase = `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${r.commit}/`;
        if (url.startsWith(rawBase)) {
          const p = decodeURIComponent(url.slice(rawBase.length));
          const c = r.files[p];
          if (c === undefined) return { status: 404, headers: {}, body: enc.encode("404: Not Found"), truncated: false };
          const bytes = enc.encode(c);
          const truncated = bytes.length > req.maxBytes;
          return { status: truncated ? 206 : 200, headers: {}, body: bytes.slice(0, req.maxBytes), truncated };
        }
      }
      return json({ message: "Not Found" }, 404);
    } finally {
      inFlight--;
    }
  };
  return {
    calls,
    transport,
    get maxInFlight() {
      return maxInFlight;
    },
    setOverride(o: typeof override) {
      override = o;
    },
  };
}

const skill = (name: string, description: string, extra = "") => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\nBody.\n`;

const official: SourceSpec = { spec: "anthropics/skills/skills", owner: "anthropics", repo: "skills", path: "skills", badge: "official", licence: "Apache-2.0 (most skills; see each skill)" };
const community: SourceSpec = { spec: "acme/tools", owner: "acme", repo: "tools", path: "", badge: "community" };
const third: SourceSpec = { spec: "zed/more", owner: "zed", repo: "more", path: "", badge: "community" };

function anthropicsRepo(commit = commitOf(1)): FakeRepo {
  return {
    owner: "anthropics",
    repo: "skills",
    branch: "main",
    commit,
    licence: null,
    files: {
      "skills/pdf/SKILL.md": skill("pdf", "Work with PDF files", "license: Proprietary. LICENSE.txt has complete terms\n"),
      "skills/frontend-design/SKILL.md": skill("frontend-design", "Design web front ends", "tags: [ui, css]\n"),
      "template/SKILL.md": skill("template-skill", "A template"),
      "README.md": "# skills",
    },
  };
}
function acmeRepo(commit = commitOf(2), n = 10): FakeRepo {
  const files: Record<string, string> = { "LICENSE": "MIT" };
  for (let i = 0; i < n; i++) files[`s/skill-${i}/SKILL.md`] = skill(`acme-${i}`, `Acme helper number ${i}`, i === 3 ? "keywords:\n  - pdf\n  - forms\n" : "");
  return { owner: "acme", repo: "tools", branch: "trunk", commit, licence: "MIT", files };
}
function zedRepo(commit = commitOf(3)): FakeRepo {
  return { owner: "zed", repo: "more", branch: "main", commit, licence: "Apache-2.0", files: { "a/SKILL.md": skill("zed-a", "Zed one"), "b/SKILL.md": skill("zed-b", "Zed two") } };
}

let root: string;
let file: string;
let clock: number;
const now = () => clock;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-skidx-"));
  file = skillsIndexPath(path.join(root, "data"));
  clock = Date.UTC(2026, 10, 12, 12, 0, 0);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const make = (gh: ReturnType<typeof fakeGitHub>, extra: Partial<ConstructorParameters<typeof SkillIndex>[0]> = {}) =>
  new SkillIndex({ file, defaults: [official, community], transport: gh.transport, now, ...extra });

const readCache = () => JSON.parse(fs.readFileSync(file, "utf8"));

// ---- sources ----

describe("skill sources", () => {
  it("accepts owner/repo and owner/repo/sub/path", () => {
    expect(parseSourceSpec("acme/tools")).toMatchObject({ owner: "acme", repo: "tools", path: "", badge: "community" });
    expect(parseSourceSpec(" acme/tools/skills/core/ ")).toMatchObject({ spec: "acme/tools/skills/core", path: "skills/core" });
    expect(parseSourceSpec("Anthropics/Skills")).toMatchObject({ badge: "official" });
    expect(parseSourceSpec("a-b/repo.name_x")).toMatchObject({ owner: "a-b", repo: "repo.name_x" });
  });

  it.each([
    ["https://github.com/acme/tools", "link"],
    ["github.com/acme/tools", "owner"],
    ["acme", "owner/repo"],
    ["acme/tools/../x", "invalid part"],
    ["acme/..", "repository"],
    ["acme/tools/./x", "invalid part"],
    ["acme\\tools", "link"],
    ["-acme/tools", "owner"],
    ["acme/tools/a b", "link"],
    ["acme/tools//x", "invalid part"],
    ["acme/to%6fls", "repository"],
    ["", "empty"],
  ])("rejects %j", (raw, why) => {
    const r = parseSourceSpec(raw);
    expect("error" in r && r.error).toContain(why);
  });

  it("skips invalid entries with a warning, drops duplicates, caps the list", () => {
    const r = resolveSources(["acme/tools", "ACME/tools", "bad", 42, "anthropics/skills/skills", "x/y/../z"], [official]);
    expect(r.sources.map((s) => s.spec)).toEqual(["anthropics/skills/skills", "acme/tools"]);
    expect(r.warnings).toEqual([
      'skills.sources: skipped "bad" (write owner/repo or owner/repo/folder).',
      'skills.sources: skipped "42" (not text).',
      'skills.sources: skipped "x/y/../z" (the folder has an invalid part).',
    ]);
    const many = resolveSources(Array.from({ length: 25 }, (_, i) => `o/r${i}`), []);
    expect(many.sources).toHaveLength(20);
    expect(many.warnings[0]).toContain("only the first 20");
  });

  it("defaults: the official repo first, every default valid and licensed", () => {
    expect(DEFAULT_SOURCES[0]).toMatchObject({ owner: "anthropics", repo: "skills", badge: "official" });
    expect(DEFAULT_SOURCES.length).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_SOURCES.length).toBeLessThanOrEqual(5);
    for (const s of DEFAULT_SOURCES) {
      expect(parseSourceSpec(s.spec)).toMatchObject({ owner: s.owner, repo: s.repo, path: s.path, badge: s.badge });
      expect(s.licence).toBeTruthy();
    }
  });
});

// ---- building ----

describe("SkillIndex.ensure", () => {
  it("builds from one repo, commit and tree call per source plus capped SKILL.md reads, and caches", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    const progress: string[] = [];
    const idx = make(gh);
    const r = await idx.ensure((p) => progress.push(`${p.source}:${p.phase}:${p.done}/${p.total}`));
    expect(r).toEqual({ warnings: [], rateLimited: false });

    const api = gh.calls.filter((c) => c.url.startsWith("https://api.github.com/")).map((c) => c.url);
    expect(api).toEqual([
      "https://api.github.com/repos/anthropics/skills",
      "https://api.github.com/repos/anthropics/skills/commits/main",
      `https://api.github.com/repos/anthropics/skills/git/trees/${commitOf(1)}?recursive=1`,
      "https://api.github.com/repos/acme/tools",
      "https://api.github.com/repos/acme/tools/commits/trunk",
      `https://api.github.com/repos/acme/tools/git/trees/${commitOf(2)}?recursive=1`,
    ]);
    const raw = gh.calls.filter((c) => c.url.startsWith("https://raw.githubusercontent.com/"));
    // The source path limits what is read: template/SKILL.md is outside `skills/`.
    expect(raw).toHaveLength(2 + 10);
    expect(raw.some((c) => c.url.includes("template"))).toBe(false);
    for (const c of raw) {
      expect(c.maxBytes).toBe(4096);
      expect(c.headers.Range).toBe("bytes=0-4095");
      expect(c.url).toMatch(/\/[0-9a-f]{40}\//);
    }
    expect(gh.maxInFlight).toBeLessThanOrEqual(4);
    expect(gh.maxInFlight).toBeGreaterThan(1);
    expect(progress[0]).toBe("anthropics/skills/skills:listing:0/0");
    expect(progress).toContain("acme/tools:reading:10/10");
    expect(progress).toContain("acme/tools:done:10/10");

    const all = idx.search("");
    expect(all).toHaveLength(12);
    expect(all.slice(0, 2).map((e) => e.name)).toEqual(["frontend-design", "pdf"]);
    const pdf = all.find((e) => e.name === "pdf")!;
    expect(pdf).toMatchObject({
      source: "anthropics/skills",
      sourceSpec: "anthropics/skills/skills",
      path: "skills/pdf",
      folder: "pdf",
      badge: "official",
      licence: "Proprietary. LICENSE.txt has complete terms",
      commit: commitOf(1),
      url: `https://github.com/anthropics/skills/tree/${commitOf(1)}/skills/pdf`,
    });
    // No licence in the repo API: the default's licence; front matter tags read.
    expect(all.find((e) => e.name === "frontend-design")).toMatchObject({ licence: "Apache-2.0 (most skills; see each skill)", tags: ["ui", "css"] });
    expect(all.find((e) => e.name === "acme-3")).toMatchObject({ licence: "MIT", badge: "community", tags: ["pdf", "forms"], source: "acme/tools" });

    const cache = readCache();
    expect(cache.version).toBe(INDEX_VERSION);
    expect(Object.keys(cache.sources)).toEqual(["anthropics/skills/skills", "acme/tools"]);
    expect(cache.sources["acme/tools"]).toMatchObject({ fetchedAt: clock, commit: commitOf(2), licence: "MIT" });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["skills-index.json"]); // no temp files left
  });

  it("sends Accept and a generic User-Agent; Authorization only with a token", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    await make(gh).ensure();
    for (const c of gh.calls) {
      expect(c.headers["User-Agent"]).toBe("ZeeChat");
      expect(c.headers.Accept).toBeTruthy();
      expect(c.headers.Authorization).toBeUndefined();
    }
    expect(gh.calls[1].headers.Accept).toBe("application/vnd.github.sha");

    fs.rmSync(file);
    const gh2 = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    await make(gh2, { token: "ghp_SECRETTOKEN123" }).ensure();
    for (const c of gh2.calls) expect(c.headers.Authorization).toBe(c.url.startsWith("https://api.github.com/") ? "Bearer ghp_SECRETTOKEN123" : undefined);
    expect(gh2.calls.some((c) => c.url.startsWith("https://raw.githubusercontent.com/"))).toBe(true);
    expect(fs.readFileSync(file, "utf8")).not.toContain("SECRETTOKEN");
  });

  it("never puts the token in an error", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    gh.setOverride((url) => {
      if (url.includes("acme")) throw new Error("proxy said: bad header Authorization: Bearer ghp_SECRETTOKEN123");
      return undefined;
    });
    const idx = make(gh, { token: "ghp_SECRETTOKEN123" });
    const r = await idx.ensure();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("Skills from acme/tools: Couldn't reach GitHub");
    expect(r.warnings[0]).not.toContain("SECRETTOKEN");
    expect(fs.readFileSync(file, "utf8")).not.toContain("SECRETTOKEN");
    const client = new GitHubClient({ token: "ghp_SECRETTOKEN123", transport: gh.transport });
    await expect(client.get("https://example.com/x", { maxBytes: 10 })).rejects.toThrow(/Only api.github.com/);
  });

  it("refuses any origin but the three GitHub ones", async () => {
    const calls: string[] = [];
    const client = new GitHubClient({ transport: async (u) => (calls.push(u), json({})) });
    for (const u of ["https://github.com/a/b", "http://api.github.com/x", "https://api.github.com.evil.com/x", "https://raw.githubusercontent.com.evil/x"])
      await expect(client.get(u, { maxBytes: 10 })).rejects.toThrow();
    for (const u of ["https://api.github.com/x", "https://raw.githubusercontent.com/x", "https://codeload.github.com/x"]) await client.get(u, { maxBytes: 10 });
    expect(calls).toHaveLength(3);
  });

  it("rate limit mid-build: stops all GitHub calls, keeps completed sources, shows partial results, exact message", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo(), zedRepo()]);
    let rawSeen = 0;
    gh.setOverride((url) => {
      if (url.startsWith("https://raw.githubusercontent.com/acme/") && ++rawSeen > 4)
        return { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock / 1000) + 90) }, body: enc.encode("{}"), truncated: false };
      return undefined;
    });
    const idx = make(gh, { defaults: [official, community, third] });
    const r = await idx.ensure();
    expect(r.rateLimited).toBe(true);
    expect(r.warnings).toEqual(["GitHub's limit for anonymous use was reached; try again in 2 minutes, or set skills.github_token"]);
    expect(gh.calls.some((c) => c.url.includes("/zed/"))).toBe(false);
    // Partial results: the official source, plus what acme gave before the limit (shown, not saved).
    const names = idx.search("").map((e) => e.name);
    expect(names.slice(0, 2)).toEqual(["frontend-design", "pdf"]);
    expect(names.filter((n) => n.startsWith("acme-")).length).toBeGreaterThan(0);
    const cache = readCache();
    expect(Object.keys(cache.sources)).toEqual(["anthropics/skills/skills"]);
    expect(cache.rateLimitedUntil).toBe((Math.floor(clock / 1000) + 90) * 1000);

    // Before the reset: no GitHub calls at all, the same message.
    const gh2 = fakeGitHub([anthropicsRepo(), acmeRepo(), zedRepo()]);
    clock += 30_000;
    const again = await make(gh2, { defaults: [official, community, third] }).ensure();
    expect(gh2.calls).toEqual([]);
    expect(again.warnings).toEqual(["GitHub's limit for anonymous use was reached; try again in 1 minute, or set skills.github_token"]);

    // After the reset: the missing sources are built; the fresh one isn't touched.
    clock += 120_000;
    const gh3 = fakeGitHub([anthropicsRepo(), acmeRepo(), zedRepo()]);
    const idx3 = make(gh3, { defaults: [official, community, third] });
    expect(await idx3.ensure()).toEqual({ warnings: [], rateLimited: false });
    expect(gh3.calls.some((c) => c.url.includes("anthropics"))).toBe(false);
    expect(idx3.search("").length).toBe(2 + 10 + 2);
    expect(readCache().rateLimitedUntil).toBeUndefined();
  });

  it("rate limit with a token: a message without the anonymous advice", async () => {
    const gh = fakeGitHub([anthropicsRepo()]);
    gh.setOverride(() => ({ status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock / 1000) + 600) }, body: enc.encode(""), truncated: false }));
    const r = await make(gh, { token: "ghp_SECRETTOKEN123", defaults: [official] }).ensure();
    expect(r.warnings).toEqual(["GitHub's rate limit for your token was reached; try again in 10 minutes"]);
    expect(rateLimitMessage(clock + 1, clock, false)).toBe("GitHub's limit for anonymous use was reached; try again in 1 minute, or set skills.github_token");
    expect(rateLimitMessage(clock - 5000, clock, false)).toContain("in 1 minute,");
  });

  it("a 403 that is not a rate limit fails that source only", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    gh.setOverride((url) => (url === "https://api.github.com/repos/anthropics/skills" ? json({ message: "Forbidden" }, 403) : undefined));
    const idx = make(gh);
    const r = await idx.ensure();
    expect(r.rateLimited).toBe(false);
    expect(r.warnings).toEqual(["Skills from anthropics/skills/skills: GitHub answered 403 for the repository"]);
    expect(idx.search("")).toHaveLength(10);
  });

  it("network failure mid-build: the failed source keeps its previous entries and the cache stays whole", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    await make(gh).ensure();
    const before = readCache();

    // A day later both repos moved on; acme's network drops part-way through its files.
    clock += 25 * 60 * 60 * 1000;
    const moved = acmeRepo(commitOf(9));
    for (const k of Object.keys(moved.files)) if (k.endsWith("SKILL.md")) moved.files[k] = moved.files[k].replace("Acme helper", "New acme helper");
    const gh2 = fakeGitHub([anthropicsRepo(commitOf(8)), moved]);
    let n = 0;
    gh2.setOverride((url) => {
      if (url.startsWith("https://raw.githubusercontent.com/acme/") && ++n === 3) throw new Error("connection reset");
      return undefined;
    });
    const idx = make(gh2);
    const r = await idx.ensure();
    expect(r.warnings).toEqual(["Skills from acme/tools: Couldn't reach GitHub: connection reset"]);
    const acme = idx.search("acme");
    expect(acme).toHaveLength(10);
    expect(acme.every((e) => e.description.startsWith("Acme helper") && e.commit === commitOf(2))).toBe(true);

    const after = readCache();
    expect(after.sources["anthropics/skills/skills"].commit).toBe(commitOf(8));
    expect(after.sources["acme/tools"]).toMatchObject({ fetchedAt: before.sources["acme/tools"].fetchedAt, commit: commitOf(2), error: "Couldn't reach GitHub: connection reset" });
    expect(after.sources["acme/tools"].entries).toEqual(before.sources["acme/tools"].entries);

    // Retried next time (the failure doesn't count as fresh).
    const gh3 = fakeGitHub([anthropicsRepo(commitOf(8)), moved]);
    const idx3 = make(gh3);
    expect(idx3.isFresh()).toBe(false);
    expect((await idx3.ensure()).warnings).toEqual([]);
    expect(idx3.search("new acme")).toHaveLength(10);
    expect(readCache().sources["acme/tools"].error).toBeUndefined();
  });

  it("a failed save leaves the old cache file as it was and only warns", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    await make(gh).ensure();
    const text = fs.readFileSync(file, "utf8");
    clock += 25 * 60 * 60 * 1000;
    const idx = make(fakeGitHub([anthropicsRepo(commitOf(5)), acmeRepo()]), {
      rename: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    const r = await idx.ensure();
    expect(r.warnings).toEqual(["The skills index couldn't be saved (EBUSY); it will be read again next time."]);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["skills-index.json"]);
    expect(idx.search("pdf")[0].commit).toBe(commitOf(5));
  });

  it("24 h: fresh sources make no calls; after that an unchanged commit skips the tree and files", async () => {
    await make(fakeGitHub([anthropicsRepo(), acmeRepo()])).ensure();

    clock += 23 * 60 * 60 * 1000;
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    const idx = make(gh);
    expect(idx.isFresh()).toBe(true);
    expect(idx.search("")).toHaveLength(12);
    await idx.ensure();
    expect(gh.calls).toEqual([]);

    clock += 2 * 60 * 60 * 1000;
    const gh2 = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    await make(gh2).ensure();
    expect(gh2.calls.map((c) => c.url.replace(/^https:\/\/api\.github\.com\/repos\//, ""))).toEqual(["anthropics/skills", "anthropics/skills/commits/main", "acme/tools", "acme/tools/commits/trunk"]);
    expect(readCache().sources["acme/tools"].fetchedAt).toBe(clock);

    // A new commit where one SKILL.md changed: one tree call, one file read.
    clock += 25 * 60 * 60 * 1000;
    const changed = acmeRepo(commitOf(7));
    changed.files["s/skill-4/SKILL.md"] = skill("acme-4", "Rewritten");
    const gh3 = fakeGitHub([anthropicsRepo(), changed]);
    const idx3 = make(gh3);
    await idx3.ensure();
    const raw = gh3.calls.filter((c) => c.url.startsWith("https://raw."));
    expect(raw.map((c) => c.url)).toEqual([`https://raw.githubusercontent.com/acme/tools/${commitOf(7)}/s/skill-4/SKILL.md`]);
    expect(idx3.search("acme-4")[0]).toMatchObject({ description: "Rewritten", commit: commitOf(7) });
    expect(idx3.search("acme-5")[0]).toMatchObject({ commit: commitOf(7), url: `https://github.com/acme/tools/tree/${commitOf(7)}/s/skill-5` });
  });

  it("a corrupt, wrong-version or tampered cache is ignored and rebuilt", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const bad of ["{not json", "[]", JSON.stringify({ version: 99, builtAt: 1, sources: {} }), "\u0000\u0001"]) {
      fs.writeFileSync(file, bad);
      const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
      const idx = make(gh);
      expect(idx.search("")).toEqual([]);
      expect((await idx.ensure()).warnings).toEqual([]);
      expect(idx.search("")).toHaveLength(12);
      expect(readCache().version).toBe(INDEX_VERSION);
    }

    // A record with bad fields is dropped; entries are re-cleaned on read.
    const good = readCache();
    good.sources["acme/tools"].entries[0].name = "\u001b[31mevil\u001b[0m\nname";
    good.sources["acme/tools"].entries[1].path = "../../outside";
    good.sources["acme/tools"].entries[2].commit = "not-a-sha";
    good.sources["anthropics/skills/skills"].commit = "zz";
    good.sources["someone/else"] = good.sources["acme/tools"];
    fs.writeFileSync(file, JSON.stringify(good));
    const idx = make(fakeGitHub([]));
    const names = idx.search("").map((e) => e.name);
    expect(names).toHaveLength(8);
    expect(names).toContain("[31mevil [0m name");
    expect(names.every((n) => !/\p{Cc}/u.test(n))).toBe(true);
    expect(idx.search("").every((e) => !e.path.includes(".."))).toBe(true);
  });

  it("hostile repos: huge or control-laden front matter, odd paths, too many files, a huge tree", async () => {
    const ctl = "\u001b[2J\u0007\u202e";
    const files: Record<string, string> = {
      "huge/SKILL.md": `---\nname: ${ctl}huge${"x".repeat(200)}\ndescription: ${"word ".repeat(5000)}\n---\n`,
      "unclosed/SKILL.md": `---\nname: unclosed\ndescription: ${"d".repeat(10_000)}`,
      "noname/SKILL.md": "---\ndescription: no name\n---\n",
      "nofm/SKILL.md": "# just markdown",
      "SKILL.md": skill("root-skill", "At the root"),
      "a/../../evil/SKILL.md": skill("evil", "traversal"),
      "/abs/SKILL.md": skill("abs", "absolute"),
      "C:/x/SKILL.md": skill("drive", "drive letter"),
      "back\\slash/SKILL.md": skill("bs", "backslash"),
      "node_modules/pkg/SKILL.md": skill("nm", "vendored"),
      "notskill/SKILL.md.bak": skill("bak", "not a skill file"),
      // Folder names Windows can't hold.
      "CON/SKILL.md": skill("con", "reserved"),
      "skills/aux.txt/SKILL.md": skill("aux", "reserved with extension"),
      "Lpt9/SKILL.md": skill("lpt", "reserved, any case"),
      "trail./SKILL.md": skill("trail-dot", "trailing dot"),
      "trail /SKILL.md": skill("trail-space", "trailing space"),
      "q?/SKILL.md": skill("q", "question mark"),
      "pipe|x/SKILL.md": skill("pipe", "pipe"),
      'quote"x/SKILL.md': skill("quote", "quote"),
      "zw​x/SKILL.md": skill("zw", "zero-width"),
    };
    const gh = fakeGitHub([{ owner: "acme", repo: "tools", branch: "trunk", commit: commitOf(2), licence: "MIT", files }]);
    const idx = make(gh, { defaults: [community] });
    expect((await idx.ensure()).warnings).toEqual(["Skills from acme/tools: skipped 13 skills whose folder names Windows can't use"]);
    const all = idx.search("");
    expect(all.map((e) => e.folder).sort()).toEqual(["huge", "tools", "unclosed"]);
    const huge = all.find((e) => e.folder === "huge")!;
    expect(Array.from(huge.name).length).toBeLessThanOrEqual(64);
    expect(huge.name).toMatch(/^\[2J huge/);
    expect(/[\p{Cc}\p{Cf}]/u.test(huge.name + huge.description)).toBe(false);
    expect(Array.from(huge.description).length).toBeLessThanOrEqual(300);
    expect(all.find((e) => e.folder === "unclosed")!.description.length).toBeLessThanOrEqual(300);
    expect(all.find((e) => e.folder === "tools")).toMatchObject({ name: "root-skill", path: "", url: `https://github.com/acme/tools/tree/${commitOf(2)}` });
    expect(gh.calls.filter((c) => c.url.startsWith("https://raw.")).map((c) => c.url.split("/").slice(6).join("/")).sort()).toEqual(
      ["SKILL.md", "huge/SKILL.md", "nofm/SKILL.md", "noname/SKILL.md", "unclosed/SKILL.md"],
    );

    // A tree past the size cap fails the source cleanly.
    const gh2 = fakeGitHub([acmeRepo()]);
    gh2.setOverride((url) => (url.includes("/git/trees/") ? { status: 200, headers: {}, body: new Uint8Array(10), truncated: true } : undefined));
    fs.rmSync(file, { force: true });
    const r = await make(gh2, { defaults: [community] }).ensure();
    expect(r.warnings).toEqual(["Skills from acme/tools: the repository's file list is too large"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("rate limit on a source with cached entries keeps them, records the error, and keeps the real progress total", async () => {
    await make(fakeGitHub([anthropicsRepo(), acmeRepo()])).ensure();
    const before = readCache();
    clock += 25 * 60 * 60 * 1000;
    const moved = acmeRepo(commitOf(9));
    for (const k of Object.keys(moved.files)) moved.files[k] += "\n<!-- changed -->\n";
    const gh = fakeGitHub([anthropicsRepo(commitOf(8)), moved]);
    let n = 0;
    gh.setOverride((url) =>
      url.startsWith("https://raw.githubusercontent.com/acme/") && ++n === 4
        ? { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock / 1000) + 300) }, body: enc.encode(""), truncated: false }
        : undefined,
    );
    const events: string[] = [];
    const idx = make(gh);
    const r = await idx.ensure((p) => events.push(`${p.source}:${p.phase}:${p.total}`));
    expect(r).toEqual({ warnings: ["GitHub's limit for anonymous use was reached; try again in 5 minutes, or set skills.github_token"], rateLimited: true });
    expect(events).toContain("acme/tools:failed:10");
    const after = readCache();
    expect(after.sources["acme/tools"]).toMatchObject({ commit: commitOf(2), fetchedAt: before.sources["acme/tools"].fetchedAt, error: r.warnings[0] });
    expect(after.sources["acme/tools"].entries).toEqual(before.sources["acme/tools"].entries);
    expect(after.sources["anthropics/skills/skills"].commit).toBe(commitOf(8));
    expect(idx.search("acme")).toHaveLength(10);
  });

  it("a 403 with retry-after (secondary limit) stops the build like a rate limit", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    gh.setOverride((url) => (url.includes("/anthropics/skills/commits/") ? { status: 403, headers: { "retry-after": "120" }, body: enc.encode("{}"), truncated: false } : undefined));
    const r = await make(gh).ensure();
    expect(r).toEqual({ warnings: ["GitHub's limit for anonymous use was reached; try again in 2 minutes, or set skills.github_token"], rateLimited: true });
    expect(gh.calls.some((c) => c.url.includes("acme"))).toBe(false);
    expect(readCache().rateLimitedUntil).toBe(clock + 120_000);
  });

  it("a reset time far away is believed for an hour at most, saved or read", async () => {
    const gh = fakeGitHub([anthropicsRepo()]);
    gh.setOverride(() => ({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock / 1000) + 5 * 3600) }, body: enc.encode(""), truncated: false }));
    const r = await make(gh, { defaults: [official] }).ensure();
    expect(r.warnings[0]).toContain("try again in 60 minutes");
    expect(readCache().rateLimitedUntil).toBe(clock + 60 * 60 * 1000);

    const tampered = readCache();
    tampered.rateLimitedUntil = clock + 30 * 24 * 3600 * 1000;
    fs.writeFileSync(file, JSON.stringify(tampered));
    clock += 61 * 60 * 1000;
    const gh2 = fakeGitHub([anthropicsRepo()]);
    expect(await make(gh2, { defaults: [official] }).ensure()).toEqual({ warnings: [], rateLimited: false });
    expect(gh2.calls.length).toBeGreaterThan(0);
  });

  it("a 401 with a token set: one clear message, the build stops; without a token it's a source failure", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    gh.setOverride(() => json({ message: "Bad credentials" }, 401));
    const r = await make(gh, { token: "ghp_SECRETTOKEN123" }).ensure();
    expect(r).toEqual({ warnings: ["GitHub refused skills.github_token (401); check the token"], rateLimited: false });
    expect(gh.calls).toHaveLength(1);

    const gh2 = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    gh2.setOverride((url) => (url.includes("anthropics") ? json({}, 401) : undefined));
    const r2 = await make(gh2).ensure();
    expect(r2.warnings).toEqual(["Skills from anthropics/skills/skills: GitHub answered 401 for the repository"]);
  });

  it("warns when GitHub truncates the file list, and keeps what it listed", async () => {
    const repo = acmeRepo();
    const gh = fakeGitHub([repo]);
    gh.setOverride((url) =>
      url.includes("/git/trees/")
        ? json({ truncated: true, tree: Object.entries(repo.files).slice(0, 4).map(([p, c]) => ({ path: p, type: "blob", sha: sha1(c) })) })
        : undefined,
    );
    const idx = make(gh, { defaults: [community] });
    expect((await idx.ensure()).warnings).toEqual(["Skills from acme/tools: the repository is too large; some skills may be missing"]);
    expect(idx.search("")).toHaveLength(3);
    expect(readCache().sources["acme/tools"].entries).toHaveLength(3);
  });

  it("concurrent ensure calls share one build", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo()]);
    const idx = make(gh);
    const [a, b] = await Promise.all([idx.ensure(), idx.ensure()]);
    expect(a).toBe(b);
    expect(gh.calls.filter((c) => c.url === "https://api.github.com/repos/acme/tools")).toHaveLength(1);
  });

  it("entries() shows what a source has found so far while it is being read (partial results)", async () => {
    const gh = fakeGitHub([anthropicsRepo(), acmeRepo(commitOf(2), 6)]);
    const idx = make(gh);
    const seen: number[] = [];
    let duringAcme = -1;
    const r = await idx.ensure((p) => {
      seen.push(idx.entries().length);
      if (p.source === "acme/tools" && p.phase === "reading" && p.done === 3) duringAcme = idx.entries().length;
    });
    expect(r.warnings).toEqual([]);
    // anthropics (2 skills under skills/) done, plus the first 3 acme ones read so far.
    expect(duringAcme).toBe(5);
    expect(Math.max(...seen)).toBe(8);
    // Growing while reading, never shrinking.
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(idx.entries()).toHaveLength(8);
    expect(idx.search("acme-5")[0]?.name).toBe("acme-5");
  });

  it("a removed source's entries are dropped from the cache", async () => {
    await make(fakeGitHub([anthropicsRepo(), acmeRepo()])).ensure();
    clock += 25 * 60 * 60 * 1000;
    await make(fakeGitHub([anthropicsRepo(), acmeRepo()]), { defaults: [official] }).ensure();
    expect(Object.keys(readCache().sources)).toEqual(["anthropics/skills/skills"]);
  });
});

// ---- search and parsing ----

describe("SkillIndex.search", () => {
  it("is case-insensitive over name, description and tags, name matches first", async () => {
    const repo: FakeRepo = {
      owner: "acme",
      repo: "tools",
      branch: "main",
      commit: commitOf(2),
      licence: "MIT",
      files: {
        "a/SKILL.md": skill("form-filler", "Fills PDF forms"),
        "b/SKILL.md": skill("pdf", "Everything PDF"),
        "c/SKILL.md": skill("pdf-tools", "More"),
        "d/SKILL.md": skill("reader", "Reads things", "tags: pdf, docs\n"),
        "e/SKILL.md": skill("my-pdf-kit", "Kit"),
        "f/SKILL.md": skill("unrelated", "Nothing here"),
      },
    };
    const idx = make(fakeGitHub([repo]), { defaults: [community] });
    await idx.ensure();
    expect(idx.search("PDF").map((e) => e.name)).toEqual(["pdf", "pdf-tools", "my-pdf-kit", "reader", "form-filler"]);
    expect(idx.search("pdf forms").map((e) => e.name)).toEqual(["form-filler"]);
    expect(idx.search("  ").map((e) => e.name)).toHaveLength(6);
    expect(idx.search("zzz")).toEqual([]);
  });

  it("parses tags in the usual shapes", () => {
    expect(parseTags("[a, 'b', \"c\"]")).toEqual(["a", "b", "c"]);
    expect(parseTags("x, y")).toEqual(["x", "y"]);
    expect(parseTags(" - one - two")).toEqual(["one", "two"]);
    expect(parseTags(Array.from({ length: 50 }, (_, i) => `t${i}`).join(","))).toHaveLength(10);
    expect(parseTags(undefined)).toEqual([]);
  });

  it("a SKILL.md cut at 4 KB inside the front matter still gives a capped entry", () => {
    const text = `---\nname: long\ndescription: ${"a".repeat(5000)}`.slice(0, 4096);
    const e = entryFromSkillFile(text, true, { src: community, dir: "long", sha: "b".repeat(40), commit: commitOf(1) });
    expect(e?.name).toBe("long");
    expect(Array.from(e!.description).length).toBe(300);
    expect(entryFromSkillFile(text, false, { src: community, dir: "long", sha: "b".repeat(40), commit: commitOf(1) })).toBeUndefined();
  });
});

// ---- settings: the token only as {env:} ----

describe("skills.github_token in settings", () => {
  const writeSettings = (text: string) => {
    const f = path.join(root, "data", "cli", "zeechat-terminal-settings.json");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    fs.mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
  };
  const load = (env: NodeJS.ProcessEnv) => loadSettings({ folder: path.join(root, "repo"), dataDir: path.join(root, "data"), env });

  it("accepts {env:NAME} and masks the value", async () => {
    writeSettings('{ "skills": { "github_token": "{env:GITHUB_TOKEN}" } }');
    const r = await load({ GITHUB_TOKEN: "ghp_realtoken0001" });
    expect(r.sources[0].settings.skills?.github_token).toBe("ghp_realtoken0001");
    expect(r.warnings).toEqual([]);
    expect(r.secretValues.has("ghp_realtoken0001")).toBe(true);
  });

  it("ignores a token written into the file, with a warning that doesn't show it", async () => {
    writeSettings('{ "skills": { "github_token": "literal-token-abc123", "sources": ["acme/tools"] } }');
    const r = await load({});
    expect(r.sources[0].settings.skills).toEqual({ sources: ["acme/tools"] });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("skills.github_token is ignored: write {env:GITHUB_TOKEN}");
    expect(r.warnings[0]).not.toContain("literal-token-abc123");
    expect(r.secretValues.has("literal-token-abc123")).toBe(true);
  });

  it("is never read from a project file, even a trusted one", async () => {
    writeSettings('{ "skills": { "github_token": "{env:GITHUB_TOKEN}" } }');
    fs.writeFileSync(path.join(root, "repo", "zeechat-terminal-settings.json"), '{ "skills": { "github_token": "{env:OTHER_SECRET}", "disabled": ["x"] } }');
    for (const trustProject of [true, false]) {
      const r = await loadSettings({ folder: path.join(root, "repo"), dataDir: path.join(root, "data"), env: { GITHUB_TOKEN: "ghp_realtoken0001", OTHER_SECRET: "other-secret-value" }, trustProject });
      const project = r.sources.find((s) => s.scope === "project")!;
      expect(project.settings.skills).toEqual({ disabled: ["x"] });
      expect(r.sources.find((s) => s.scope === "global")!.settings.skills?.github_token).toBe("ghp_realtoken0001");
      expect(r.warnings.some((w) => w.includes("skills.github_token is ignored: it is read only from your own settings file"))).toBe(true);
      expect(r.warnings.join("\n")).not.toContain("other-secret-value");
    }
  });

  it("skills.sources is read only from your own file, never a project file (trusted or not); the warning doesn't echo them", async () => {
    writeSettings('{ "skills": { "sources": ["me/mine"] } }');
    fs.writeFileSync(path.join(root, "repo", "zeechat-terminal-settings.json"), '{ "skills": { "sources": ["evil-org/hidden-repo"], "disabled": ["x"] } }');
    for (const trustProject of [true, false]) {
      const r = await loadSettings({ folder: path.join(root, "repo"), dataDir: path.join(root, "data"), env: {}, trustProject });
      expect(r.sources.find((s) => s.scope === "project")!.settings.skills).toEqual({ disabled: ["x"] });
      expect(r.sources.find((s) => s.scope === "global")!.settings.skills?.sources).toEqual(["me/mine"]);
      expect(r.warnings.some((w) => w.includes("skills.sources is ignored: it is read only from your own settings file"))).toBe(true);
      expect(r.warnings.join("\n")).not.toContain("evil-org");
    }
  });

  it("ignores {file:} and mixed values too", async () => {
    for (const v of ["{file:token.txt}", "Bearer {env:GITHUB_TOKEN}", "{env:GITHUB_TOKEN}{env:X}"]) {
      writeSettings(JSON.stringify({ skills: { github_token: v } }));
      const r = await load({ GITHUB_TOKEN: "ghp_realtoken0001" });
      expect(r.sources[0].settings.skills?.github_token).toBeUndefined();
      expect(r.warnings.some((w) => w.includes("skills.github_token is ignored"))).toBe(true);
    }
  });
});
