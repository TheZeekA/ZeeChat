// `/skills`: the user's skills and the public skills index (spec Goal 2, calls 4, 11, 12, 13).
//
// Two tabs (Tab switches):
// - Installed: your skills (official / community from skills.json, "local" for a folder made by
//   hand) and the project's (`project`, or "not offered: …" when the folder isn't trusted or a skill
//   of yours has the same name). Space turns one on or off (settings `skills.disabled` in your own
//   file; the `skill` tool refuses a turned-off skill at once), `u` updates one installed from
//   GitHub (shows what changes first, y/n, default n), `d` removes one of yours (y/n, default n).
//   Project skills are read-only here except on/off.
// - Browse: the index of public skills, built the first time it opens (a progress line and the
//   skills found so far while it builds). Type to search; Down/Enter go to the results; Enter reads
//   one (description, source and link, licence, the whole SKILL.md, the file list; Up/Down/PgUp/
//   PgDn scroll); `i` installs it after the warning (default Cancel); `l` installs from a GitHub link.
//
// Every change ends with the notice "Skill changes apply from the next /new.". Everything from the
// index, GitHub and SKILL.md files is untrusted: cleaned (control and format characters stripped)
// and capped before it is drawn. Work runs one change at a time; Esc never waits for it, and work
// that finishes after the screen closed changes nothing on screen.

import { Box } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EnsureResult, IndexEntry, IndexProgress, SkillBadge } from "../skills/index";
import type { InstalledRecord, InstallProgress, InstallResult, InstallTarget, SkillPreview, UpdatePlan } from "../skills/install";
import { cleanText, type LoadedSkills } from "../skills/load";
import { useKeys, type Key } from "./keys";
import { StyledLine, seg, statusMark, truncate, wrapLine, type Line } from "./lines";
import { useGlyphs } from "./theme";

export const SKILL_CHANGE_NOTICE = "Skill changes apply from the next /new.";
export const OFFICIAL_SKILL_WARNING = "From Anthropic's skills repository. It changes how the AI works and can include scripts; the AI asks before running any of them.";
export const COMMUNITY_SKILL_WARNING = "Community skill, not checked by ZeeChat or Anthropic. It changes how the AI works and can include scripts; the AI asks before running any of them.";
export const NOT_TRUSTED_LABEL = "not offered: folder not trusted";
export const SHADOWED_LABEL = "not offered: same name as your skill";

export const skillWarning = (badge: SkillBadge) => (badge === "official" ? OFFICIAL_SKILL_WARNING : COMMUNITY_SKILL_WARNING);

/** The parts of SkillIndex the screen uses. */
export interface SkillIndexLike {
  search(query: string): IndexEntry[];
  ensure(onProgress?: (p: IndexProgress) => void): Promise<EnsureResult>;
}

/** The parts of SkillInstaller the screen uses. */
export interface SkillInstallerLike {
  installed(): Record<string, InstalledRecord>;
  recordProblem(): string | undefined;
  preview(from: IndexEntry | InstallTarget): Promise<SkillPreview>;
  resolveLink(link: string): Promise<InstallTarget>;
  install(from: IndexEntry | InstallTarget, onProgress?: (p: InstallProgress) => void): Promise<InstallResult>;
  planUpdate(name: string, onProgress?: (p: InstallProgress) => void): Promise<UpdatePlan>;
  applyUpdate(plan: UpdatePlan, onProgress?: (p: InstallProgress) => void): Promise<InstallResult>;
  remove(name: string): Promise<{ warnings: string[] }>;
}

export interface SkillsBackend {
  index: SkillIndexLike;
  installer: SkillInstallerLike;
  /** The session's skills now (loadSkillsSync with its folders, trust and `skills.disabled`). */
  load(): LoadedSkills;
  /** Settings `skills.disabled` in effect now. */
  disabled(): readonly string[] | undefined;
  /** Writes `skills.disabled` in the user's settings file and takes it into the session's settings. */
  setEnabled(name: string, on: boolean): Promise<string | undefined | void>;
}

export interface SkillsViewProps {
  backend: SkillsBackend;
  /** Keys are taken only while active (a permission prompt over it takes them). */
  active?: boolean;
  onClose(): void;
  /**
   * The transcript notice: once per successful change (naming the skill, then "Skill changes apply
   * from the next /new."), and for a failure that ends after the screen was closed ("error").
   */
  onNotice?(text: string, tone?: "info" | "error"): void;
  width?: number;
  maxRows?: number;
  onRows?(rows: number): void;
}

type Tab = "installed" | "browse";
type Tone = "info" | "warn" | "error";

interface Row {
  name: string;
  title?: string;
  description: string;
  scope: "user" | "project";
  /** official / community / local / project / not offered: … */
  label: string;
  enabled: boolean;
  record?: InstalledRecord;
  /** A recorded skill whose folder is missing or couldn't be read. */
  broken?: boolean;
}

/** What the warning screen installs. */
interface Pending {
  from: IndexEntry | InstallTarget;
  folder: string;
  /** `owner/repo`. */
  source: string;
  badge: SkillBadge;
  url: string;
}

type Screen =
  | { kind: "main" }
  | { kind: "detail"; entry: IndexEntry; preview?: SkillPreview; error?: string; scroll: number }
  | { kind: "link"; text: string; error?: string }
  | { kind: "warn"; pending: Pending; install: boolean; back: Screen }
  | { kind: "plan"; plan: UpdatePlan; scroll: number }
  | { kind: "confirm"; name: string }
  | { kind: "working"; text: string }
  | { kind: "done"; text: string; tone: Tone; extra?: string[] };

const MAX_LINK = 1000;
const MAX_QUERY = 100;
const FILES_SHOWN = 200;
const STILL_WORKING = "Still working on the last change…";
/** Typed text: no control, format, private-use or unassigned characters (zero-width, bidi overrides). */
const typed = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "");

/** One line of untrusted text: control and format characters gone, whitespace collapsed, capped. */
const one = (s: unknown, max: number) => cleanText(typeof s === "string" ? s : String(s ?? ""), max);

/** Untrusted multi-line text (SKILL.md): newlines kept, tabs as spaces, every other control or format character dropped. */
export function cleanBlock(text: string): string {
  return text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[^\S\n ]/g, " ")
    .replace(/[\p{Cc}]/gu, (c) => (c === "\n" ? "\n" : ""))
    .replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "");
}

const errText = (e: unknown) => one(e instanceof Error ? e.message : String(e), 600);

function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function installPhase(p: InstallProgress, what: string): string {
  if (p.phase === "resolving") return `${what}: checking the source…`;
  if (p.phase === "listing") return `${what}: listing its files…`;
  if (p.phase === "downloading") return `${what}: downloading ${p.done}/${p.total} files…`;
  return `${what}: saving…`;
}

function pendingFrom(from: IndexEntry | InstallTarget): Pending {
  if ("source" in from) return { from, folder: from.folder, source: from.source, badge: from.badge, url: from.url };
  return { from, folder: from.folder, source: `${from.owner}/${from.repo}`, badge: from.badge, url: from.url };
}

/** The Installed tab's rows: your skills, then the project's (offered or not). */
function installedRows(backend: SkillsBackend): { rows: Row[]; warnings: string[] } {
  const loaded = backend.load();
  let records: Record<string, InstalledRecord> = {};
  const warnings = [...loaded.warnings];
  try {
    records = backend.installer.installed();
    const p = backend.installer.recordProblem();
    if (p) warnings.push(p);
  } catch (e) {
    warnings.push(`skills.json: ${errText(e)}`);
  }
  const off = new Set((backend.disabled() ?? []).map((n) => String(n).toLowerCase()));
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const s of loaded.skills) {
    const rec = s.scope === "user" ? records[s.name.toLowerCase()] : undefined;
    rows.push({
      name: s.name,
      ...(s.title ? { title: s.title } : {}),
      description: s.description,
      scope: s.scope,
      label: s.scope === "project" ? "project" : (rec?.badge ?? "local"),
      enabled: s.enabled,
      ...(rec ? { record: rec } : {}),
    });
    if (s.scope === "user") seen.add(s.name.toLowerCase());
  }
  for (const [key, rec] of Object.entries(records)) {
    if (seen.has(key)) continue;
    rows.push({ name: key, description: "", scope: "user", label: rec.badge, enabled: !off.has(key), record: rec, broken: true });
  }
  for (const n of loaded.notOffered) {
    rows.push({ name: n.name, description: "", scope: n.scope, label: n.reason === "untrusted" ? NOT_TRUSTED_LABEL : SHADOWED_LABEL, enabled: !off.has(n.name.toLowerCase()) });
  }
  const rank = (r: Row) => (r.scope === "user" ? 0 : 1);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { rows, warnings };
}

export function SkillsView({ backend, active = true, onClose, onNotice, width = 80, maxRows = 10, onRows }: SkillsViewProps) {
  const g = useGlyphs();
  const [tab, setTab] = useState<Tab>("installed");
  const [screen, setScreen] = useState<Screen>({ kind: "main" });
  const [message, setMessage] = useState<{ text: string; tone: Tone } | undefined>(undefined);
  const [rev, setRev] = useState(0);
  const [selName, setSelName] = useState<string | undefined>(undefined);
  // Browse.
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(true);
  const [at, setAt] = useState(0);
  const [progress, setProgress] = useState<IndexProgress | undefined>(undefined);
  const [building, setBuilding] = useState(false);
  const [indexWarnings, setIndexWarnings] = useState<string[]>([]);
  const [, bump] = useState(0);

  const alive = useRef(true);
  const busy = useRef(false);
  const started = useRef(false);
  const detailSeq = useRef(0);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  // The index is built the first time Browse opens; what is found shows as it arrives.
  useEffect(() => {
    if (tab !== "browse" || started.current) return;
    started.current = true;
    setBuilding(true);
    let p: Promise<EnsureResult>;
    try {
      p = backend.index.ensure((pr) => {
        if (!alive.current) return;
        setProgress(pr);
        bump((n) => n + 1);
      });
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (r) => {
        if (!alive.current) return;
        setBuilding(false);
        setProgress(undefined);
        setIndexWarnings(r.warnings.map((w) => one(w, 300)));
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBuilding(false);
        setProgress(undefined);
        setIndexWarnings([errText(e)]);
      },
    );
  }, [tab, backend]);

  const installed = useMemo(() => (tab === "installed" ? installedRows(backend) : { rows: [], warnings: [] }), [tab, rev, backend]);
  const rows = installed.rows;
  const rowKey = (r: Row) => `${r.scope}:${r.name}`;
  const selFound = rows.findIndex((r) => rowKey(r) === selName);
  const sel = selFound >= 0 ? selFound : 0;
  const cur: Row | undefined = rows[sel];

  let results: IndexEntry[] = [];
  if (tab === "browse") {
    try {
      results = backend.index.search(query);
    } catch {
      results = [];
    }
  }
  const atB = Math.max(0, Math.min(at, results.length - 1));

  /**
   * Runs one work item (one at a time). `then`/`failed` get the outcome while the screen is open.
   * `report.ok`: a change; its notice (naming the skill) goes to the transcript on success whether
   * the screen is open or not. `report.fail`: what failed; when the screen was closed meanwhile,
   * the failure goes to the transcript instead of being lost.
   */
  const run = <T,>(start: Screen | undefined, work: () => Promise<T>, then: (v: T) => void, failed: (e: unknown) => void, report: { ok?: (v: T) => string; fail: string }) => {
    if (busy.current) {
      setMessage({ text: STILL_WORKING, tone: "warn" });
      return;
    }
    busy.current = true;
    setMessage(undefined);
    if (start) setScreen(start);
    let p: Promise<T>;
    try {
      p = work();
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (v) => {
        busy.current = false;
        if (report.ok) onNotice?.(`${report.ok(v)} ${SKILL_CHANGE_NOTICE}`);
        if (alive.current) {
          setRev((n) => n + 1);
          then(v);
        }
      },
      (e: unknown) => {
        busy.current = false;
        if (alive.current) {
          setRev((n) => n + 1);
          failed(e);
        } else onNotice?.(`${report.fail}: ${errText(e)}`, "error");
      },
    );
  };

  const working = (text: string) => (alive.current ? setScreen({ kind: "working", text: one(text, 300) }) : undefined);

  const openDetail = (entry: IndexEntry) => {
    const mine = ++detailSeq.current;
    setMessage(undefined);
    setScreen({ kind: "detail", entry, scroll: 0 });
    let p: Promise<SkillPreview>;
    try {
      p = backend.installer.preview(entry);
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (preview) => {
        if (alive.current && mine === detailSeq.current) setScreen((s) => (s.kind === "detail" && s.entry === entry ? { ...s, preview } : s));
      },
      (e: unknown) => {
        if (alive.current && mine === detailSeq.current) setScreen((s) => (s.kind === "detail" && s.entry === entry ? { ...s, error: errText(e) } : s));
      },
    );
  };

  const doInstall = (pending: Pending) => {
    const n = one(pending.folder, 64);
    const what = `Installing "${n}"`;
    run(
      { kind: "working", text: `${what}…` },
      () => backend.installer.install(pending.from, (p) => working(installPhase(p, what))),
      (r) =>
        setScreen({
          kind: "done",
          text: `Installed "${one(r.name, 64)}" (${r.record.badge}). ${SKILL_CHANGE_NOTICE}`,
          tone: "info",
          extra: r.warnings.map((w) => one(w, 300)),
        }),
      (e) => setScreen({ kind: "done", text: errText(e), tone: "error" }),
      { ok: (r) => `Installed "${one(r.name, 64)}".`, fail: `Couldn't install "${n}"` },
    );
  };

  const resolveLink = (text: string) => {
    const link = text.trim();
    if (!link) return setScreen({ kind: "link", text, error: "Paste a GitHub link to a skill's folder." });
    run(
      { kind: "working", text: "Reading the link…" },
      () => backend.installer.resolveLink(link),
      (target) => setScreen({ kind: "warn", pending: pendingFrom(target), install: false, back: { kind: "main" } }),
      (e) => setScreen({ kind: "link", text, error: errText(e) }),
      { fail: "Couldn't read the GitHub link" },
    );
  };

  const startUpdate = (row: Row) => {
    const name = row.name;
    const n = one(name, 64);
    run(
      { kind: "working", text: `Checking "${n}" for updates…` },
      () => backend.installer.planUpdate(name, (p) => working(installPhase(p, `Checking "${name}"`))),
      (plan) => (plan.upToDate ? setScreen({ kind: "done", text: `"${one(plan.name, 64)}" is up to date.`, tone: "info" }) : setScreen({ kind: "plan", plan, scroll: 0 })),
      (e) => setScreen({ kind: "done", text: errText(e), tone: "error" }),
      { fail: `Couldn't check "${n}" for updates` },
    );
  };

  const applyUpdate = (plan: UpdatePlan) => {
    const n = one(plan.name, 64);
    const what = `Updating "${n}"`;
    run(
      { kind: "working", text: `${what}…` },
      () => backend.installer.applyUpdate(plan, (p) => working(installPhase(p, what))),
      (r) => setScreen({ kind: "done", text: `Updated "${one(r.name, 64)}". ${SKILL_CHANGE_NOTICE}`, tone: "info", extra: r.warnings.map((w) => one(w, 300)) }),
      (e) => setScreen({ kind: "done", text: errText(e), tone: "error" }),
      { ok: (r) => `Updated "${one(r.name, 64)}".`, fail: `Couldn't update "${n}"` },
    );
  };

  const remove = (name: string) => {
    const n = one(name, 64);
    run(
      { kind: "working", text: `Removing "${n}"…` },
      () => backend.installer.remove(name),
      (r) => setScreen({ kind: "done", text: `Removed "${n}". ${SKILL_CHANGE_NOTICE}`, tone: "info", extra: r.warnings.map((w) => one(w, 300)) }),
      (e) => setScreen({ kind: "done", text: errText(e), tone: "error" }),
      { ok: () => `Removed "${n}".`, fail: `Couldn't remove "${n}"` },
    );
  };

  const toggle = (row: Row) => {
    const on = !row.enabled;
    const n = one(row.name, 64);
    setSelName(rowKey(row));
    run(
      undefined,
      () => backend.setEnabled(row.name, on),
      (note) =>
        note
          ? setMessage({ text: `Turned on "${n}" in your settings, but it is ${one(note, 300)}.`, tone: "warn" })
          : setMessage({ text: `${on ? "Turned on" : "Turned off"} "${n}". ${SKILL_CHANGE_NOTICE}`, tone: "info" }),
      (e) => setMessage({ text: `Couldn't turn "${n}" ${on ? "on" : "off"}: ${errText(e)}`, tone: "error" }),
      { ok: () => `Turned ${on ? "on" : "off"} "${n}".`, fail: `Couldn't turn "${n}" ${on ? "on" : "off"}` },
    );
  };

  const switchTab = () => {
    setMessage(undefined);
    setTab((t) => (t === "installed" ? "browse" : "installed"));
  };

  const isText = (k: Key, c: string) => k.kind === "text" && !k.paste && k.text.toLowerCase() === c;

  // ---- the lines (built before the keys: scrolling needs their count) ----
  const room = Math.max(10, width - 2);
  const s = screen;

  const dEntry = s.kind === "detail" ? s.entry : undefined;
  const dPreview = s.kind === "detail" ? s.preview : undefined;
  const dError = s.kind === "detail" ? s.error : undefined;
  // Keyed on what is shown, not the screen state: scrolling never re-wraps the text.
  const detailBody = useMemo((): Line[] => {
    if (!dEntry) return [];
    const e = dEntry;
    const out: Line[] = [];
    const dim = (t: string) => out.push([seg(truncate(t, room, g.ellipsis), { dim: true })]);
    const source = one(e.source, 120);
    out.push([seg(truncate(one(e.name, 64), Math.max(4, room - 12), g.ellipsis), { bold: true }), seg(`  ${e.badge === "official" ? "official" : "community"}`, { role: e.badge === "official" ? "accent" : "warning" })]);
    dim(`  source   ${source}  https://github.com/${source}`);
    dim(`  folder   ${one(e.url, 400)}`);
    if (e.licence) dim(`  licence  ${one(e.licence, 80)}`);
    if (e.description) for (const r of wrapLine([seg(one(e.description, 1000))], room - 2)) out.push([seg("  "), ...r]);
    out.push([]);
    if (dError) {
      for (const [i, r] of wrapLine([seg(dError, { role: "error" })], room - 2).entries()) out.push(i === 0 ? [statusMark("error", g), ...r] : [seg("  "), ...r]);
      return out;
    }
    if (!dPreview) {
      dim("  Reading SKILL.md…");
      return out;
    }
    out.push([seg("SKILL.md", { bold: true })]);
    for (const l of cleanBlock(dPreview.skillMd).split("\n")) {
      for (const r of wrapLine([seg(l)], room - 2)) out.push([seg("  "), ...r]);
    }
    out.push([]);
    const files = dPreview.files;
    out.push([seg(`Files (${files.length}, ${sizeText(dPreview.totalBytes)})`, { bold: true })]);
    for (const f of files.slice(0, FILES_SHOWN)) dim(`  ${one(f.path, 200)}  ${sizeText(f.size)}`);
    if (files.length > FILES_SHOWN) dim(`  …and ${files.length - FILES_SHOWN} more`);
    return out;
  }, [dEntry, dPreview, dError, room, g]);

  const dPlan = s.kind === "plan" ? s.plan : undefined;
  const planBody = useMemo((): Line[] => {
    if (!dPlan) return [];
    const p = dPlan;
    const out: Line[] = [];
    const row = (t: string, style: Partial<Line[number]> = {}) => out.push([seg(truncate(t, room, g.ellipsis), style)]);
    row(`  from ${one(p.fromCommit, 12).slice(0, 7)} to ${one(p.target.commit, 12).slice(0, 7)} (${one(p.target.owner, 40)}/${one(p.target.repo, 100)})`, { dim: true });
    row(`  ${p.added.length} added, ${p.removed.length} removed, ${p.changed.length} changed`);
    for (const f of p.added) row(`  + ${one(f, 200)}`, { role: "success" });
    for (const f of p.removed) row(`  - ${one(f, 200)}`, { role: "error" });
    for (const f of p.changed) row(`  ~ ${one(f, 200)}`);
    if (p.local.length) {
      row("  Your own changes in this skill's folder:", { bold: true });
      for (const l of p.local) {
        const what = l.change === "edited" ? "changed locally — will be replaced" : l.change === "deleted" ? "deleted locally — will be restored" : "added locally — will be removed";
        row(`  ${one(l.path, 200)}: ${what}`, { role: "warning" });
      }
    }
    return out;
  }, [dPlan, room, g]);

  const bodyRows = Math.max(3, maxRows);
  const scrollMax = (n: number) => Math.max(0, n - bodyRows);

  const scrollKeys = (k: Key, cur: number, total: number): number | undefined => {
    const max = scrollMax(total);
    if (k.kind === "up") return Math.max(0, cur - 1);
    if (k.kind === "down") return Math.min(max, cur + 1);
    if (k.kind === "pageup") return Math.max(0, cur - (bodyRows - 1));
    if (k.kind === "pagedown") return Math.min(max, cur + (bodyRows - 1));
    if (k.kind === "home") return 0;
    if (k.kind === "end") return max;
    return undefined;
  };

  useKeys((k) => {
    if (s.kind === "working") {
      // The work goes on; its result shows when it ends (or only the notice, once closed).
      if (k.kind === "escape") onClose();
      return;
    }
    if (s.kind === "done") {
      if (k.kind === "escape" || k.kind === "enter") setScreen({ kind: "main" });
      return;
    }
    // Off the main screen a message answers the key just pressed; the next key clears it.
    if (message && s.kind !== "main") setMessage(undefined);
    if (s.kind === "confirm") {
      if (isText(k, "y")) remove(s.name);
      else setScreen({ kind: "main" });
      return;
    }
    if (s.kind === "plan") {
      if (isText(k, "y")) return applyUpdate(s.plan);
      if (k.kind === "escape" || k.kind === "enter" || isText(k, "n")) return setScreen({ kind: "main" });
      const next = scrollKeys(k, s.scroll, planBody.length);
      if (next !== undefined) setScreen({ ...s, scroll: next });
      return;
    }
    if (s.kind === "warn") {
      if (k.kind === "escape") return setScreen(s.back);
      if (k.kind === "left" || k.kind === "right" || k.kind === "up" || k.kind === "down" || k.kind === "tab") return setScreen({ ...s, install: !s.install });
      if (k.kind === "enter") {
        if (s.install) doInstall(s.pending);
        else setScreen(s.back);
      }
      return;
    }
    if (s.kind === "link") {
      if (k.kind === "escape") return setScreen({ kind: "main" });
      if (k.kind === "enter") return resolveLink(s.text);
      if (k.kind === "backspace") return setScreen({ ...s, text: Array.from(s.text).slice(0, -1).join(""), error: undefined });
      if (k.kind === "clearline") return setScreen({ ...s, text: "", error: undefined });
      if (k.kind === "text") {
        const add = typed(k.text);
        if (s.text.length + add.length <= MAX_LINK) setScreen({ ...s, text: s.text + add, error: undefined });
      }
      return;
    }
    if (s.kind === "detail") {
      if (k.kind === "escape") {
        detailSeq.current++;
        return setScreen({ kind: "main" });
      }
      // Offered only once the skill could be read (a refusal shows its reason instead).
      if (isText(k, "i") && s.preview && !s.error) {
        if (busy.current) return setMessage({ text: STILL_WORKING, tone: "warn" });
        return setScreen({ kind: "warn", pending: pendingFrom(s.entry), install: false, back: s });
      }
      const next = scrollKeys(k, s.scroll, detailBody.length);
      if (next !== undefined) setScreen({ ...s, scroll: next });
      return;
    }
    // the main screen
    if (k.kind === "tab") return switchTab();
    if (tab === "installed") {
      if (k.kind === "escape") return onClose();
      const move = (i: number) => {
        setMessage(undefined);
        const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
        setSelName(r ? rowKey(r) : undefined);
      };
      if (k.kind === "up") return move(sel - 1);
      if (k.kind === "down") return move(sel + 1);
      if (k.kind === "pageup") return move(sel - maxRows);
      if (k.kind === "pagedown") return move(sel + maxRows);
      if (!cur) return;
      if (isText(k, " ")) return toggle(cur);
      if (isText(k, "u")) {
        if (cur.scope === "project") return setMessage({ text: "Project skills are read-only here; only on/off can change.", tone: "warn" });
        if (!cur.record) return setMessage({ text: `"${one(cur.name, 64)}" wasn't installed from GitHub, so it can't be updated.`, tone: "warn" });
        return startUpdate(cur);
      }
      if (isText(k, "d")) {
        if (cur.scope === "project") return setMessage({ text: "Project skills are read-only here; only on/off can change.", tone: "warn" });
        if (busy.current) return setMessage({ text: STILL_WORKING, tone: "warn" });
        setSelName(rowKey(cur));
        return setScreen({ kind: "confirm", name: cur.name });
      }
      return;
    }
    // Browse
    if (searching) {
      if (k.kind === "escape") {
        if (query) {
          setQuery("");
          setAt(0);
        } else onClose();
        return;
      }
      if (k.kind === "enter" || k.kind === "down") {
        if (results.length) setSearching(false);
        return;
      }
      if (k.kind === "backspace") {
        setAt(0);
        return setQuery(Array.from(query).slice(0, -1).join(""));
      }
      if (k.kind === "clearline") {
        setAt(0);
        return setQuery("");
      }
      if (k.kind === "text") {
        const add = typed(k.text);
        if (query.length + add.length <= MAX_QUERY) {
          setAt(0);
          setQuery(query + add);
        }
      }
      return;
    }
    if (k.kind === "escape") return onClose();
    if (k.kind === "up") {
      if (atB === 0) return setSearching(true);
      return setAt(atB - 1);
    }
    if (k.kind === "down") return setAt(Math.min(results.length - 1, atB + 1));
    if (k.kind === "pageup") return setAt(Math.max(0, atB - maxRows));
    if (k.kind === "pagedown") return setAt(Math.max(0, Math.min(results.length - 1, atB + maxRows)));
    if (k.kind === "enter") {
      const e = results[atB];
      if (e) openDetail(e);
      return;
    }
    if (k.kind === "text" && !k.paste && k.text === "/") return setSearching(true);
    if (isText(k, "l")) {
      if (busy.current) return setMessage({ text: STILL_WORKING, tone: "warn" });
      return setScreen({ kind: "link", text: "" });
    }
  }, active);

  const lines: Line[] = [];
  const dimLine = (t: string) => lines.push([seg(truncate(t, room, g.ellipsis), { dim: true })]);
  const head = (keys: string) =>
    lines.push([
      seg("Skills", { bold: true }),
      seg("  "),
      seg(" Installed ", tab === "installed" ? { inverse: true, bold: true } : { dim: true }),
      seg(" "),
      seg(" Browse ", tab === "browse" ? { inverse: true, bold: true } : { dim: true }),
      seg(truncate(`  ${keys}`, Math.max(0, room - 29), g.ellipsis), { dim: true }),
    ]);
  const warnRows = (list: string[], max: number) => {
    for (const w of list.slice(0, max)) lines.push([statusMark("warn", g), seg(truncate(one(w, 300), room - 2, g.ellipsis), { role: "warning" })]);
    if (list.length > max) dimLine(`  …and ${list.length - max} more`);
  };

  if (s.kind === "detail") {
    head(`${s.preview && !s.error ? "i install · " : ""}Up/Down/PgUp/PgDn scroll · Esc back`);
    const top = Math.min(s.scroll, scrollMax(detailBody.length));
    lines.push(...detailBody.slice(top, top + bodyRows));
    if (detailBody.length > bodyRows) dimLine(`  (${top + 1}–${Math.min(detailBody.length, top + bodyRows)} of ${detailBody.length} lines)`);
  } else if (s.kind === "warn") {
    head("Left/Right choose · Enter confirm · Esc back");
    const p = s.pending;
    const source = one(p.source, 140);
    lines.push([seg(truncate(`Install "${one(p.folder, 64)}" from ${source}?`, room, g.ellipsis), { bold: true })]);
    for (const r of wrapLine([seg(skillWarning(p.badge), { role: "warning" })], room - 2)) lines.push([seg("  "), ...r]);
    dimLine(`  source  https://github.com/${source}`);
    dimLine(`  folder  ${one(p.url, 400)}`);
    lines.push([
      seg("  "),
      seg(" Cancel ", s.install ? { dim: true } : { inverse: true, bold: true }),
      seg("  "),
      seg(" Install ", s.install ? { inverse: true, bold: true, role: "warning" } : { dim: true }),
    ]);
  } else if (s.kind === "link") {
    head("Enter continue · Esc back");
    lines.push([seg("Install from a GitHub link", { bold: true })]);
    dimLine("  A link to a skill's folder, e.g. https://github.com/owner/repo/tree/main/skills/name");
    const shown = one(s.text, MAX_LINK);
    lines.push([seg(`${g.marker} `, { bold: true }), seg(truncate(shown, Math.max(4, room - 4), g.ellipsis)), seg(" ", { inverse: true })]);
    if (s.error) lines.push([statusMark("warn", g), seg(truncate(s.error, room - 2, g.ellipsis), { role: "warning" })]);
  } else if (s.kind === "plan") {
    head("y update · n or Enter cancel · Up/Down scroll");
    lines.push([seg(truncate(`Update "${one(s.plan.name, 64)}"?`, room, g.ellipsis), { bold: true })]);
    const top = Math.min(s.scroll, scrollMax(planBody.length));
    lines.push(...planBody.slice(top, top + bodyRows));
    if (planBody.length > bodyRows) dimLine(`  (${top + 1}–${Math.min(planBody.length, top + bodyRows)} of ${planBody.length} lines)`);
    // An update brings in new content from the source: the same warning as an install.
    for (const r of wrapLine([seg(skillWarning(s.plan.target.badge), { role: "warning" })], room - 2)) lines.push([seg("  "), ...r]);
    lines.push([statusMark("warn", g), seg("Update? y/n (default n)", { role: "warning" })]);
  } else if (s.kind === "working") {
    head("Esc close (the change goes on)");
    dimLine(`  ${s.text}`);
  } else if (s.kind === "done") {
    head("Enter or Esc back");
    const rowsOut = wrapLine([seg(s.text, s.tone === "info" ? {} : { role: s.tone === "error" ? "error" : "warning" })], room - 2);
    rowsOut.slice(0, 6).forEach((r, i) => lines.push(i === 0 && s.tone !== "info" ? [statusMark(s.tone === "error" ? "error" : "warn", g), ...r] : [seg("  "), ...r]));
    if (s.extra?.length) warnRows(s.extra, 4);
  } else if (tab === "installed") {
    head("Up/Down choose · Space on/off · u update · d remove · Tab browse · Esc close");
    if (rows.length === 0) dimLine("  No skills yet. Tab opens Browse to find some.");
    const nameW = Math.min(28, Math.max(6, ...rows.map((r) => one(r.name, 64).length)));
    const labelW = Math.min(36, Math.max(...rows.map((r) => r.label.length), 5));
    const first = Math.max(0, Math.min(sel - Math.floor(maxRows / 2), rows.length - maxRows));
    rows.slice(first, first + maxRows).forEach((r, i) => {
      const on = first + i === sel;
      const used = 2 + nameW + 2 + 3 + 2 + labelW + 2;
      const desc = r.broken ? "folder missing or unreadable" : r.title ? `${one(r.title, 64)}: ${r.description}` : r.description;
      lines.push([
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(one(r.name, 64), nameW, g.ellipsis).padEnd(nameW), { bold: on }),
        seg("  "),
        seg(r.enabled ? "on " : "off", r.enabled ? { role: "success", marker: true } : { dim: true }),
        seg("  "),
        seg(truncate(r.label, labelW, g.ellipsis).padEnd(labelW), { dim: true, ...(r.label.startsWith("not offered") ? { role: "warning" as const } : {}) }),
        seg("  "),
        seg(truncate(one(desc, 300), Math.max(0, room - used), g.ellipsis), r.broken ? { role: "warning" } : { dim: !on }),
      ]);
    });
    warnRows(installed.warnings, 4);
  } else {
    head(searching ? "Type to search · Down results · Tab installed · Esc close" : "Enter read · / search · l install from a link · Tab installed · Esc close");
    lines.push([seg(`${g.marker} `, { bold: true }), seg("Search: ", { dim: true }), seg(truncate(one(query, MAX_QUERY), Math.max(4, room - 12), g.ellipsis)), ...(searching ? [seg(" ", { inverse: true })] : [])]);
    if (building) {
      const p = progress;
      const src = p ? one(p.source, 120) : "";
      if (!p) dimLine("  Reading the skills index…");
      else if (p.phase === "reading") dimLine(`  Reading skills from ${src}… ${p.done}/${p.total}`);
      else if (p.phase === "listing") dimLine(`  Listing skills in ${src}…`);
      else dimLine(`  Reading the skills index… (${src} ${p.phase})`);
    }
    if (results.length === 0 && !building) dimLine(query ? "  No skill matches." : "  No skills found.");
    const nameW = Math.min(30, Math.max(8, ...results.slice(0, 200).map((e) => one(e.name, 64).length)));
    const first = Math.max(0, Math.min(atB - Math.floor(maxRows / 2), results.length - maxRows));
    results.slice(first, first + maxRows).forEach((e, i) => {
      const on = !searching && first + i === atB;
      const used = 2 + nameW + 2 + 9 + 2 + 24 + 2;
      lines.push([
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(one(e.name, 64), nameW, g.ellipsis).padEnd(nameW), { bold: on }),
        seg("  "),
        seg((e.badge === "official" ? "official" : "community").padEnd(9), e.badge === "official" ? { role: "accent" } : { dim: true }),
        seg("  "),
        seg(truncate(one(e.source, 120), 24, g.ellipsis).padEnd(24), { dim: true }),
        seg("  "),
        seg(truncate(one(e.description, 300), Math.max(0, room - used), g.ellipsis), { dim: !on }),
      ]);
    });
    if (results.length > 0) dimLine(`  ${results.length} skill${results.length === 1 ? "" : "s"}`);
    warnRows(indexWarnings, 3);
  }

  if (s.kind === "confirm") lines.push([statusMark("warn", g), seg(truncate(`Remove "${one(s.name, 64)}"? Its folder is deleted. y/n (default n)`, room - 2, g.ellipsis), { role: "warning" })]);
  else if (message && s.kind !== "working" && s.kind !== "done") {
    const t = truncate(one(message.text, 600), room - 2, g.ellipsis);
    lines.push(message.tone === "info" ? [seg("  "), seg(t, { dim: true })] : [statusMark(message.tone === "error" ? "error" : "warn", g), seg(t, { role: message.tone === "error" ? "error" : "warning" })]);
  }

  useEffect(() => {
    onRows?.(lines.length);
  }, [lines.length, onRows]);

  return (
    <Box flexDirection="column" width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
