import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { GitHubRateLimitError } from "../skills/github";
import type { EnsureResult, IndexEntry, IndexProgress } from "../skills/index";
import type { InstalledRecord, InstallResult, InstallTarget, SkillPreview, UpdatePlan } from "../skills/install";
import type { LoadedSkills, Skill } from "../skills/load";
import { COMMUNITY_SKILL_WARNING, NOT_TRUSTED_LABEL, OFFICIAL_SKILL_WARNING, SHADOWED_LABEL, SKILL_CHANGE_NOTICE, SkillsView, type SkillsBackend, type SkillInstallerLike } from "./SkillsView";
import { tick } from "./testkit";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const RIGHT = "\x1b[C";
const PGDN = "\x1b[6~";
const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);

const entry = (name: string, over: Partial<IndexEntry> = {}): IndexEntry => ({
  name,
  description: `Does ${name} things`,
  tags: [],
  source: "obra/superpowers",
  sourceSpec: "obra/superpowers/skills",
  path: `skills/${name}`,
  folder: name,
  badge: "community",
  licence: "MIT",
  commit: C1,
  sha: "a".repeat(40),
  url: `https://github.com/obra/superpowers/tree/${C1}/skills/${name}`,
  ...over,
});

const official = (name: string) =>
  entry(name, { source: "anthropics/skills", sourceSpec: "anthropics/skills/skills", badge: "official", licence: "Apache-2.0", url: `https://github.com/anthropics/skills/tree/${C1}/skills/${name}` });

const record = (badge: "official" | "community" = "community"): InstalledRecord => ({
  source: badge === "official" ? "anthropics/skills" : "obra/superpowers",
  path: "skills/x",
  commit: C1,
  badge,
  url: "https://github.com/x/y",
  installedAt: "2026-11-12T00:00:00.000Z",
  files: {},
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function preview(e: IndexEntry, skillMd = `---\nname: ${e.name}\n---\n# ${e.name}\n\nLine one of the body.\n`): SkillPreview {
  return {
    target: { owner: e.source.split("/")[0], repo: e.source.split("/")[1], path: e.path, commit: e.commit, folder: e.folder, badge: e.badge, url: e.url },
    skillMd,
    files: [
      { path: "SKILL.md", sha: "b".repeat(40), size: 120 },
      { path: "scripts/run.py", sha: "c".repeat(40), size: 2048 },
    ],
    totalBytes: 2168,
  };
}

function installer(over: Partial<SkillInstallerLike> = {}) {
  const ok = (name: string, badge: "official" | "community" = "community"): InstallResult => ({ name, record: record(badge), warnings: [] });
  return {
    installed: vi.fn(() => ({})),
    recordProblem: vi.fn(() => undefined),
    preview: vi.fn(async (from: IndexEntry | InstallTarget) => preview("source" in from ? from : entry(from.folder))),
    resolveLink: vi.fn(async (): Promise<InstallTarget> => ({ owner: "anthropics", repo: "skills", path: "skills/pdf", commit: C2, folder: "pdf", badge: "official", url: `https://github.com/anthropics/skills/tree/${C2}/skills/pdf` })),
    install: vi.fn(async (from: IndexEntry | InstallTarget) => ok(from.folder, from.badge)),
    planUpdate: vi.fn(),
    applyUpdate: vi.fn(),
    remove: vi.fn(async () => ({ warnings: [] })),
    ...over,
  };
}

interface FakeOpts {
  user?: string[];
  project?: string[];
  notOffered?: { name: string; reason: "untrusted" | "shadowed" }[];
  records?: Record<string, InstalledRecord>;
  entries?: IndexEntry[];
  ensure?: (onProgress?: (p: IndexProgress) => void) => Promise<EnsureResult>;
  warnings?: string[];
  inst?: Partial<SkillInstallerLike>;
  setEnabled?: (name: string, on: boolean) => Promise<void>;
}

function backend(o: FakeOpts = {}) {
  let disabled: string[] = [];
  const entries = o.entries ?? [];
  const inst = installer({ installed: vi.fn(() => o.records ?? {}), ...o.inst });
  const skill = (name: string, scope: "user" | "project"): Skill => ({ name, description: `${name} help`, scope, dir: `C:\\${scope}\\${name}`, enabled: !disabled.includes(name.toLowerCase()) });
  const b: SkillsBackend = {
    index: {
      search: (q) => entries.filter((e) => e.name.includes(q.trim().toLowerCase())),
      ensure: o.ensure ?? (async () => ({ warnings: [], rateLimited: false })),
    },
    installer: inst,
    load: (): LoadedSkills => ({
      skills: [...(o.user ?? []).map((n) => skill(n, "user")), ...(o.project ?? []).map((n) => skill(n, "project"))],
      notOffered: (o.notOffered ?? []).map((n) => ({ name: n.name, scope: "project", dir: `C:\\p\\${n.name}`, reason: n.reason })),
      warnings: o.warnings ?? [],
    }),
    disabled: () => disabled,
    setEnabled: vi.fn(
      o.setEnabled ??
        (async (name: string, on: boolean) => {
          disabled = on ? disabled.filter((d) => d !== name.toLowerCase()) : [...disabled, name.toLowerCase()];
        }),
    ),
  };
  return { b, inst, entries };
}

function show(b: SkillsBackend, extra: { onNotice?: (t: string) => void; onClose?: () => void; width?: number; maxRows?: number } = {}) {
  return render(<SkillsView backend={b} onClose={extra.onClose ?? (() => {})} onNotice={extra.onNotice} width={extra.width ?? 200} maxRows={extra.maxRows ?? 10} />);
}

async function keys(stdin: { write(s: string): void }, ...ks: string[]) {
  for (const k of ks) {
    stdin.write(k);
    await tick(25);
  }
}

describe("SkillsView: Installed", () => {
  it("lists your skills (official/community/local), project ones, and not-offered ones with their reasons", async () => {
    const { b } = backend({
      user: ["alpha", "beta", "handmade"],
      project: ["proj"],
      notOffered: [
        { name: "secret", reason: "untrusted" },
        { name: "alpha", reason: "shadowed" },
      ],
      records: { alpha: record("official"), beta: record("community") },
      warnings: ['skills: skipped "bad" (no SKILL.md)'],
      inst: { recordProblem: () => "skills.json it isn't valid JSON" },
    });
    const { lastFrame } = show(b);
    await tick(30);
    const f = lastFrame() ?? "";
    expect(f).toMatch(/alpha\s+on\s+official/);
    expect(f).toMatch(/beta\s+on\s+community/);
    expect(f).toMatch(/handmade\s+on\s+local/);
    expect(f).toMatch(/proj\s+on\s+project/);
    expect(f).toContain(`secret    on   ${NOT_TRUSTED_LABEL}`);
    expect(f).toContain(SHADOWED_LABEL);
    expect(f).toContain('skills: skipped "bad" (no SKILL.md)');
    expect(f).toContain("skills.json it isn't valid JSON");
  });

  it("Space turns a skill off and on through the settings (user and project alike), with the notice", async () => {
    const { b } = backend({ user: ["alpha"], project: ["proj"] });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, " ");
    await tick(20);
    expect(b.setEnabled).toHaveBeenCalledWith("alpha", false);
    expect(lastFrame()).toMatch(/alpha\s+off/);
    expect(lastFrame()).toContain(`Turned off "alpha". ${SKILL_CHANGE_NOTICE}`);
    expect(onNotice).toHaveBeenCalledWith(`Turned off "alpha". ${SKILL_CHANGE_NOTICE}`);
    await keys(stdin, DOWN, " ");
    await tick(20);
    expect(b.setEnabled).toHaveBeenLastCalledWith("proj", false);
    expect(lastFrame()).toMatch(/proj\s+off\s+project/);
    await keys(stdin, UP, " ");
    await tick(20);
    expect(b.setEnabled).toHaveBeenLastCalledWith("alpha", true);
    expect(lastFrame()).toMatch(/alpha\s+on/);
  });

  it("one change at a time: a second Space while the first is writing says so", async () => {
    const d = deferred<void>();
    const { b } = backend({ user: ["alpha"], setEnabled: () => d.promise });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, " ", " ");
    expect(b.setEnabled).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Still working on the last change");
    d.resolve();
    await tick(20);
  });

  it("a toggle that can't be saved shows why and sends no notice", async () => {
    const { b } = backend({ user: ["alpha"], setEnabled: async () => Promise.reject(new Error("settings.jsonc:1: not valid JSON")) });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, " ");
    await tick(20);
    expect(lastFrame()).toContain('Couldn\'t turn "alpha" off: settings.jsonc:1: not valid JSON');
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("turning on a skill a project file still turns off says so", async () => {
    let note: string | undefined;
    const { b } = backend({ user: ["alpha"] });
    const plain = b.setEnabled;
    b.setEnabled = vi.fn(async (n: string, on: boolean) => note ?? plain(n, on));
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, " "); // off (your file)
    await tick(20);
    note = "still turned off by G:\\p\\zeechat.jsonc"; // on in your file; the project still lists it
    await keys(stdin, " ");
    await tick(20);
    expect(b.setEnabled).toHaveBeenLastCalledWith("alpha", true);
    expect(lastFrame()).toMatch(/alpha\s+off/);
    expect(lastFrame()).toContain('Turned on "alpha" in your settings, but it is still turned off by G:\\p\\zeechat.jsonc.');
  });

  it("u shows the update summary (local edits flagged), default n; y applies it with the notice", async () => {
    const plan: UpdatePlan = {
      name: "beta",
      fromCommit: C1,
      target: { owner: "obra", repo: "superpowers", path: "skills/beta", commit: C2, folder: "beta", badge: "community", url: "https://github.com/obra/superpowers" },
      files: [],
      added: ["new.md"],
      removed: ["old.md"],
      changed: ["SKILL.md"],
      local: [
        { path: "notes.md", change: "edited" },
        { path: "mine.txt", change: "added" },
      ],
      upToDate: false,
    };
    const { b, inst } = backend({
      user: ["beta"],
      records: { beta: record() },
      inst: { planUpdate: vi.fn(async () => plan), applyUpdate: vi.fn(async () => ({ name: "beta", record: record(), warnings: [] })) },
    });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, "u");
    await tick(20);
    expect(inst.planUpdate).toHaveBeenCalledWith("beta", expect.any(Function));
    let f = lastFrame() ?? "";
    expect(f).toContain('Update "beta"?');
    expect(f).toContain("1 added, 1 removed, 1 changed");
    expect(f).toContain("+ new.md");
    expect(f).toContain("- old.md");
    expect(f).toContain("~ SKILL.md");
    expect(f).toContain("notes.md: changed locally — will be replaced");
    expect(f).toContain("mine.txt: added locally — will be removed");
    expect(f).toContain("y/n (default n)");
    // An update brings in new upstream content: the install warning (exact text) too.
    expect(f).toContain(COMMUNITY_SKILL_WARNING);
    // Enter is the default: no.
    await keys(stdin, ENTER);
    expect(inst.applyUpdate).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    await keys(stdin, "u");
    await tick(20);
    await keys(stdin, "y");
    await tick(20);
    expect(inst.applyUpdate).toHaveBeenCalledWith(plan, expect.any(Function));
    f = lastFrame() ?? "";
    expect(f).toContain(`Updated "beta". ${SKILL_CHANGE_NOTICE}`);
    expect(onNotice).toHaveBeenCalledWith(`Updated "beta". ${SKILL_CHANGE_NOTICE}`);
  });

  it("u: up to date says so; not from GitHub or a project skill is refused", async () => {
    const { b, inst } = backend({
      user: ["beta", "handmade"],
      project: ["proj"],
      records: { beta: record() },
      inst: { planUpdate: vi.fn(async () => ({ name: "beta", upToDate: true }) as UpdatePlan) },
    });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, "u");
    await tick(20);
    expect(lastFrame()).toContain('"beta" is up to date.');
    await keys(stdin, ENTER, DOWN, "u");
    expect(lastFrame()).toContain(`"handmade" wasn't installed from GitHub, so it can't be updated.`);
    await keys(stdin, DOWN, "u");
    expect(lastFrame()).toContain("Project skills are read-only here; only on/off can change.");
    await keys(stdin, "d");
    expect(lastFrame()).toContain("Project skills are read-only here");
    expect(inst.planUpdate).toHaveBeenCalledTimes(1);
    expect(inst.remove).not.toHaveBeenCalled();
  });

  it("d asks first (default n); y removes with the notice", async () => {
    const { b, inst } = backend({ user: ["beta"], records: { beta: record() } });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, "d");
    expect(lastFrame()).toContain('Remove "beta"? Its folder is deleted. y/n (default n)');
    await keys(stdin, ENTER);
    expect(inst.remove).not.toHaveBeenCalled();
    expect(lastFrame()).not.toContain("Remove \"beta\"?");
    await keys(stdin, "d", "n");
    expect(inst.remove).not.toHaveBeenCalled();
    await keys(stdin, "d", "y");
    await tick(20);
    expect(inst.remove).toHaveBeenCalledWith("beta");
    expect(lastFrame()).toContain(`Removed "beta". ${SKILL_CHANGE_NOTICE}`);
    expect(onNotice).toHaveBeenCalledWith(`Removed "beta". ${SKILL_CHANGE_NOTICE}`);
  });
});

describe("SkillsView: Browse", () => {
  it("shows the skills found so far and a progress line while the index builds", async () => {
    const all = [entry("brainstorming"), entry("debugging"), entry("planning")];
    const live: IndexEntry[] = [];
    const d = deferred<EnsureResult>();
    let progress: ((p: IndexProgress) => void) | undefined;
    const b: SkillsBackend = {
      ...backend().b,
      index: {
        search: (q) => live.filter((e) => e.name.includes(q)),
        ensure: (p) => {
          progress = p;
          return d.promise;
        },
      },
    };
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB);
    expect(lastFrame()).toContain("Reading the skills index…");
    live.push(all[0]);
    progress?.({ source: "obra/superpowers/skills", phase: "reading", done: 12, total: 40 });
    await tick(30);
    let f = lastFrame() ?? "";
    expect(f).toContain("Reading skills from obra/superpowers/skills… 12/40");
    expect(f).toContain("brainstorming");
    expect(f).not.toContain("debugging");
    live.push(all[1]);
    progress?.({ source: "obra/superpowers/skills", phase: "reading", done: 13, total: 40 });
    await tick(30);
    expect(lastFrame()).toContain("debugging");
    live.push(all[2]);
    d.resolve({ warnings: ["Skills from acme/tools: Couldn't reach GitHub: timeout"], rateLimited: false });
    await tick(30);
    f = lastFrame() ?? "";
    expect(f).not.toContain("Reading skills from");
    expect(f).toContain("planning");
    expect(f).toContain("Skills from acme/tools: Couldn't reach GitHub: timeout");
    // Typing searches.
    await keys(stdin, "deb");
    f = lastFrame() ?? "";
    expect(f).toContain("debugging");
    expect(f).not.toContain("planning");
  });

  it("the rate-limit message is shown as it comes", async () => {
    const msg = "GitHub's limit for anonymous use was reached; try again in 12 minutes, or set skills.github_token";
    const { b } = backend({ ensure: async () => ({ warnings: [msg], rateLimited: true }) });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB);
    await tick(20);
    expect(lastFrame()).toContain(msg);
  });

  it("Enter reads an entry: name, badge, source and link, licence, description, the whole SKILL.md (scrollable), files", async () => {
    const e = entry("debugging", { description: "Find root causes" });
    const body = Array.from({ length: 30 }, (_, i) => `body line ${i + 1}`).join("\n");
    const { b, inst } = backend({ entries: [e], inst: { preview: vi.fn(async () => preview(e, `---\nname: debugging\n---\n${body}\n`)) } });
    const { lastFrame, stdin } = show(b, { maxRows: 12 });
    await tick(30);
    await keys(stdin, TAB, DOWN, ENTER);
    await tick(20);
    expect(inst.preview).toHaveBeenCalledWith(e);
    let f = lastFrame() ?? "";
    expect(f).toMatch(/debugging\s+community/);
    expect(f).toContain("source   obra/superpowers  https://github.com/obra/superpowers");
    expect(f).toContain(`folder   ${e.url}`);
    expect(f).toContain("licence  MIT");
    expect(f).toContain("Find root causes");
    expect(f).toContain("SKILL.md");
    expect(f).toContain("body line 1");
    expect(f).not.toContain("body line 30");
    await keys(stdin, PGDN, PGDN, PGDN);
    f = lastFrame() ?? "";
    expect(f).toContain("body line 30");
    expect(f).toContain("Files (2, 2.1 KB)");
    expect(f).toContain("scripts/run.py");
    await keys(stdin, UP);
    expect(lastFrame()).not.toBe(f);
  });

  it("i on an official skill: the official warning, Cancel by default (Enter cancels)", async () => {
    const e = official("pdf");
    const { b, inst } = backend({ entries: [e] });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB, DOWN, ENTER);
    await tick(20);
    await keys(stdin, "i");
    const f = lastFrame() ?? "";
    expect(f).toContain('Install "pdf" from anthropics/skills?');
    expect(f).toContain(OFFICIAL_SKILL_WARNING);
    expect(f).not.toContain("Community skill");
    expect(f).toContain("source  https://github.com/anthropics/skills");
    expect(f).toMatch(/Cancel\s+Install/);
    await keys(stdin, ENTER);
    expect(inst.install).not.toHaveBeenCalled();
    // Back on the detail.
    expect(lastFrame()).toContain("i install");
    await keys(stdin, "i", ESC);
    expect(inst.install).not.toHaveBeenCalled();
  });

  it("i on a community skill: the community warning; Install → progress → result and notice", async () => {
    const e = entry("debugging");
    const d = deferred<InstallResult>();
    let onProgress: ((p: { phase: "downloading"; done: number; total: number }) => void) | undefined;
    const { b, inst } = backend({
      entries: [e],
      inst: {
        install: vi.fn((_from, p) => {
          onProgress = p as typeof onProgress;
          return d.promise;
        }),
      },
    });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, TAB, DOWN, ENTER);
    await tick(20);
    await keys(stdin, "i");
    expect(lastFrame()).toContain(COMMUNITY_SKILL_WARNING);
    expect(lastFrame()).not.toContain("From Anthropic's skills repository");
    await keys(stdin, RIGHT, ENTER);
    expect(inst.install).toHaveBeenCalledWith(e, expect.any(Function));
    onProgress?.({ phase: "downloading", done: 2, total: 5 });
    await tick(20);
    expect(lastFrame()).toContain('Installing "debugging": downloading 2/5 files…');
    d.resolve({ name: "debugging", record: record(), warnings: [] });
    await tick(20);
    expect(lastFrame()).toContain(`Installed "debugging" (community). ${SKILL_CHANGE_NOTICE}`);
    expect(onNotice).toHaveBeenCalledWith(`Installed "debugging". ${SKILL_CHANGE_NOTICE}`);
  });

  it("install errors (rate limit, refusals) are shown as their messages; no notice", async () => {
    const e = entry("debugging");
    const msg = "GitHub's limit for anonymous use was reached; try again in 3 minutes, or set skills.github_token";
    const { b } = backend({ entries: [e], inst: { install: vi.fn(async () => Promise.reject(new GitHubRateLimitError(msg, 0))) } });
    const onNotice = vi.fn();
    const { lastFrame, stdin } = show(b, { onNotice });
    await tick(30);
    await keys(stdin, TAB, DOWN, ENTER);
    await tick(20);
    await keys(stdin, "i", RIGHT, ENTER);
    await tick(20);
    expect(lastFrame()).toContain(msg);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("l: a GitHub link is resolved first, then the warning for the resolved repo (default Cancel)", async () => {
    const { b, inst } = backend({ entries: [entry("debugging")] });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB, DOWN, "l");
    expect(lastFrame()).toContain("Install from a GitHub link");
    await keys(stdin, "https://github.com/anthropics/skills/tree/main/skills/pdf", ENTER);
    await tick(20);
    expect(inst.resolveLink).toHaveBeenCalledWith("https://github.com/anthropics/skills/tree/main/skills/pdf");
    const f = lastFrame() ?? "";
    expect(f).toContain('Install "pdf" from anthropics/skills?');
    expect(f).toContain(OFFICIAL_SKILL_WARNING);
    await keys(stdin, ENTER);
    expect(inst.install).not.toHaveBeenCalled();
  });

  it("l: a bad link shows the reason and stays on the input", async () => {
    const { b } = backend({ entries: [entry("debugging")], inst: { resolveLink: vi.fn(async () => Promise.reject(new Error("Write a GitHub link like https://github.com/owner/repo/tree/main/skills/name"))) } });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB, DOWN, "l", "nope", ENTER);
    await tick(20);
    expect(lastFrame()).toContain("Write a GitHub link like");
    expect(lastFrame()).toContain("Install from a GitHub link");
  });

  it("Esc while installing closes at once; the late result doesn't crash and still sends the notice", async () => {
    const d = deferred<InstallResult>();
    const { b } = backend({ entries: [entry("debugging")], inst: { install: vi.fn(() => d.promise) } });
    const onClose = vi.fn();
    const onNotice = vi.fn();
    const r = show(b, { onClose, onNotice });
    await tick(30);
    await keys(r.stdin, TAB, DOWN, ENTER);
    await tick(20);
    await keys(r.stdin, "i", RIGHT, ENTER, ESC);
    expect(onClose).toHaveBeenCalled();
    r.unmount();
    d.resolve({ name: "debugging", record: record(), warnings: [] });
    await tick(20);
    expect(onNotice).toHaveBeenCalledWith(`Installed "debugging". ${SKILL_CHANGE_NOTICE}`);
  });

  it("Esc while installing, then the install fails: the failure reaches the transcript (cleaned), no change notice", async () => {
    const d = deferred<InstallResult>();
    const { b } = backend({ entries: [entry("debugging")], inst: { install: vi.fn(() => d.promise) } });
    const onNotice = vi.fn();
    const r = show(b, { onClose: () => r.unmount(), onNotice });
    await tick(30);
    await keys(r.stdin, TAB, DOWN, ENTER);
    await tick(20);
    await keys(r.stdin, "i", RIGHT, ENTER, ESC);
    d.reject(new Error("Refused: the skill contains a symbolic link (\"x‮\x07\")."));
    await tick(20);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith('Couldn\'t install "debugging": Refused: the skill contains a symbolic link ("x ").', "error");
  });

  it("a preview that fails shows the reason and offers no install", async () => {
    const { b, inst } = backend({ entries: [entry("debugging")], inst: { preview: vi.fn(async () => Promise.reject(new Error("Refused: SKILL.md is larger than 256 KB."))) } });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB, DOWN, ENTER);
    await tick(20);
    expect(lastFrame()).toContain("Refused: SKILL.md is larger than 256 KB.");
    expect(lastFrame()).not.toContain("i install");
    await keys(stdin, "i");
    expect(lastFrame()).not.toContain(COMMUNITY_SKILL_WARNING);
    expect(inst.install).not.toHaveBeenCalled();
  });

  it("while a change is running, i on a detail says so on that screen (no warning opened)", async () => {
    const d = deferred<void>();
    const { b, inst } = backend({ user: ["alpha"], entries: [entry("debugging")], setEnabled: () => d.promise });
    const { lastFrame, stdin } = show(b);
    await tick(30);
    await keys(stdin, " ", TAB, DOWN, ENTER);
    await tick(20);
    await keys(stdin, "i");
    expect(lastFrame()).toContain("Still working on the last change");
    expect(lastFrame()).not.toContain(COMMUNITY_SKILL_WARNING);
    expect(inst.install).not.toHaveBeenCalled();
    d.resolve();
    await tick(20);
    await keys(stdin, "i");
    expect(lastFrame()).toContain(COMMUNITY_SKILL_WARNING);
  });

  it("the search box drops zero-width, bidi and control characters", async () => {
    const { b } = backend({ entries: [entry("debugging")] });
    const { lastFrame, frames, stdin } = show(b);
    await tick(30);
    await keys(stdin, TAB, "de​b‮u");
    expect(lastFrame()).toContain("Search: debu");
    expect(lastFrame()).toContain("debugging");
    for (const f of frames) {
      expect(f).not.toContain("‮");
      expect(f).not.toContain("​");
    }
  });
});

describe("SkillsView: hostile text", () => {
  const evil = "\x1b[2J\x1b]8;;https://evil\x07X\u202Egnp.exe\u0007";
  it("cleans every string from the index, SKILL.md, file paths and warnings before drawing", async () => {
    const e = entry("evil", {
      name: `ev${evil}il`,
      description: `desc ${evil}`,
      source: `obra/sup${evil}`,
      folder: `fold${evil}`,
      licence: `MIT${evil}`,
      url: `https://github.com/x${evil}`,
    });
    const md = `---\nname: evil\n---\n# Title ${evil}\n\x1b[31mred\x1b[0m line\n\u202Eright-to-left\n`;
    const p = preview(e, md);
    p.files.push({ path: `scripts/${evil}.py`, sha: "d".repeat(40), size: 3 });
    const { b } = backend({
      entries: [e],
      user: ["mine"],
      warnings: [`skills: skipped "${evil}"`],
      inst: { preview: vi.fn(async () => p) },
    });
    // The Installed tab with hostile names, titles and descriptions (as if a loader let them through).
    b.load = () => ({
      skills: [
        { name: `mi${evil}ne`, title: `ti${evil}tle`, description: `de${evil}sc`, scope: "user", dir: "C:\\u\\x", enabled: true },
        { name: `pr${evil}oj`, description: `pd${evil}`, scope: "project", dir: "C:\\p\\x", enabled: false },
      ],
      notOffered: [{ name: `no${evil}t`, scope: "project", dir: "C:\\p\\y", reason: "untrusted" }],
      warnings: [`skills: skipped "${evil}"`],
    });
    const { lastFrame, frames, stdin } = show(b, { maxRows: 30 });
    await tick(30);
    const installedFrame = lastFrame() ?? "";
    expect(installedFrame).toContain("mi [2J ]8;;https://evil Xgn");
    expect(installedFrame).toContain("ti [2J ]8;;https://evil Xgnp.exe tle");
    await keys(stdin, TAB);
    expect(lastFrame()).toContain("ev [2J ]8;;https://evil Xgnp.");
    await keys(stdin, DOWN, ENTER);
    await tick(20);
    // The ESC goes; what is left is plain text.
    expect(lastFrame()).toContain("[31mred[0m line");
    expect(lastFrame()).toContain("right-to-left");
    await keys(stdin, "i");
    await keys(stdin, ESC, ESC, TAB);
    for (const f of frames) {
      expect(f).not.toContain("\u202E");
      expect(f).not.toContain("\x07");
      expect(f).not.toContain("\x1b[2J");
      expect(f).not.toContain("\x1b]8;;https://evil");
      expect(f).not.toContain("\x1b[31mred");
    }
  });
});
