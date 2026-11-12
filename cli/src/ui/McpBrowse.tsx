// `/mcp` → `b`: the official MCP Registry. Type to search (3+ characters; empty lists everything),
// Enter searches, Up/Down choose, Enter again reads an entry, `i` installs it. Installing: the
// program check (npx / uvx; winget offered through the shell tool's approval prompt when missing)
// → the warning (default Cancel) → the form for required arguments and variables (secrets masked)
// → secrets stored, the settings entry written, the server started. Esc goes back one step.
// Everything from the registry is cleaned and capped before it is drawn (registry.ts cleanText).

import { Box } from "ink";
import { useEffect, useRef, useState } from "react";
import { installPreview, installWarning, planInstall, RUNNER_SOURCE, WINGET, type InstallField, type InstallPlan, type InstallResult, type PlanResult, type Runner } from "../mcp/install";
import { cleanText, MIN_SEARCH, type RegistryEntry, type RegistryPage } from "../mcp/registry";
import { MAX_SECRET_CHARS } from "../mcp/secrets";
import { useKeys, type Key } from "./keys";
import { MCP_CHANGE_NOTICE } from "./McpView";
import { StyledLine, seg, statusMark, truncate, wrapLine, type Line } from "./lines";
import { useGlyphs } from "./theme";

/** What the browser needs to install (McpInstaller). */
export interface McpInstallerLike {
  findRunner(runner: Runner): string | undefined;
  readonly canInstallRunner: boolean;
  installRunner(runner: Runner): Promise<{ path?: string; message: string }>;
  nameFor(plan: InstallPlan): string;
  install(plan: InstallPlan, values: Record<string, string>): Promise<InstallResult>;
}

export interface McpBrowseProps {
  registry: { search(query: string, cursor?: string): Promise<RegistryPage> };
  installer: McpInstallerLike;
  /** Keys are taken only while active (a permission prompt over it takes them). */
  active?: boolean;
  /** A reply is running: the shell tool waits for it before winget runs. */
  replyRunning?: boolean;
  onClose(): void;
  onNotice?(text: string): void;
  width?: number;
  maxRows?: number;
  onRows?(rows: number): void;
}

type Screen =
  | { kind: "list" }
  | { kind: "detail"; entry: RegistryEntry; plan: PlanResult }
  | { kind: "prereq"; entry: RegistryEntry; plan: InstallPlan; busy: boolean; note?: string }
  | { kind: "warn"; entry: RegistryEntry; plan: InstallPlan; install: boolean }
  | { kind: "form"; entry: RegistryEntry; plan: InstallPlan; values: Record<string, string>; at: number; error?: string }
  | { kind: "installing"; plan: InstallPlan }
  | { kind: "done"; text: string; tone: "info" | "error" | "warn"; reason?: string };

const MAX_TYPED = 1024;

export function McpBrowse({ registry, installer, active = true, replyRunning = false, onClose, onNotice, width = 80, maxRows = 10, onRows }: McpBrowseProps) {
  const g = useGlyphs();
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<string | undefined>(undefined);
  const [entries, setEntries] = useState<RegistryEntry[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "warn" | "error" | "info" } | undefined>(undefined);
  const [at, setAt] = useState(0);
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const seq = useRef(0);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const load = (q: string, more: boolean) => {
    const mine = ++seq.current;
    setLoading(true);
    setMessage(undefined);
    registry.search(q, more ? cursor : undefined).then(
      (page) => {
        if (!alive.current || mine !== seq.current) return;
        setLoading(false);
        setSearched(q);
        setEntries((old) => (more ? [...old, ...page.entries.filter((e) => !old.some((o) => o.server.name === e.server.name))] : page.entries));
        setCursor(page.nextCursor);
        if (!more) setAt(0);
      },
      (e: unknown) => {
        if (!alive.current || mine !== seq.current) return;
        setLoading(false);
        setMessage({ text: cleanText(e instanceof Error ? e.message : String(e), 300), tone: "error" });
      },
    );
  };

  useEffect(() => {
    load("", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startInstall = (entry: RegistryEntry, plan: InstallPlan) => {
    if (!installer.findRunner(plan.runner)) setScreen({ kind: "prereq", entry, plan, busy: false });
    else setScreen({ kind: "warn", entry, plan, install: false });
  };

  const afterWarning = (entry: RegistryEntry, plan: InstallPlan) => {
    const values: Record<string, string> = {};
    for (const f of plan.fields) if (f.default !== undefined) values[f.key] = f.default;
    if (plan.fields.length === 0) runInstall(plan, values);
    else setScreen({ kind: "form", entry, plan, values, at: 0 });
  };

  const runInstall = (plan: InstallPlan, values: Record<string, string>) => {
    setScreen({ kind: "installing", plan });
    let p: Promise<InstallResult>;
    try {
      p = installer.install(plan, values);
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (r) => {
        if (!alive.current) return;
        if (r.error) return setScreen({ kind: "done", text: r.error, tone: "error" });
        onNotice?.(MCP_CHANGE_NOTICE);
        const st = r.status;
        if (st?.state === "running") {
          setScreen({ kind: "done", text: `Installed ${r.name} (${plan.pinned}) and started it: ${st.tools} ${st.tools === 1 ? "tool" : "tools"}. ${MCP_CHANGE_NOTICE}`, tone: "info" });
        } else {
          setScreen({
            kind: "done",
            text: `Installed ${r.name} (${plan.pinned}), but it didn't start; fix or remove it in /mcp.`,
            tone: "warn",
            ...(st?.reason ? { reason: st.reason } : {}),
          });
        }
      },
      (e: unknown) => {
        if (alive.current) setScreen({ kind: "done", text: cleanText(e instanceof Error ? e.message : String(e), 300), tone: "error" });
      },
    );
  };

  const formKeys = (s: Extract<Screen, { kind: "form" }>, k: Key) => {
    const f = s.plan.fields[s.at];
    const v = s.values[f.key] ?? "";
    const set = (value: string) => setScreen({ ...s, values: { ...s.values, [f.key]: value }, error: undefined });
    const limit = f.secret ? MAX_SECRET_CHARS : MAX_TYPED;
    if (k.kind === "escape") return setScreen({ kind: "detail", entry: s.entry, plan: { ok: true, plan: s.plan } });
    if (k.kind === "up") return setScreen({ ...s, at: Math.max(0, s.at - 1) });
    if (k.kind === "down" || k.kind === "tab") return setScreen({ ...s, at: Math.min(s.plan.fields.length - 1, s.at + 1) });
    if ((k.kind === "left" || k.kind === "right") && f.choices && !f.secret) {
      const opts = f.required ? f.choices : ["", ...f.choices];
      const i = opts.indexOf(v);
      const n = opts.length;
      const right = k.kind === "right";
      return set(opts[i < 0 ? (right ? 0 : n - 1) : (i + (right ? 1 : n - 1)) % n]);
    }
    if (k.kind === "backspace") return set(Array.from(v).slice(0, -1).join(""));
    if (k.kind === "clearline") return set("");
    if (k.kind === "text") {
      if (f.choices && !f.secret) return;
      const add = k.text.replace(/[\r\n]/g, "");
      if (v.length + add.length > limit) return setScreen({ ...s, error: f.secret ? `At most ${MAX_SECRET_CHARS} characters.` : `At most ${MAX_TYPED} characters.` });
      return set(v + add);
    }
    if (k.kind === "enter") {
      if (s.at < s.plan.fields.length - 1) return setScreen({ ...s, at: s.at + 1 });
      const missing = s.plan.fields.findIndex((x) => x.required && !(s.values[x.key] ?? ""));
      if (missing >= 0) return setScreen({ ...s, at: missing, error: `${s.plan.fields[missing].label} is required.` });
      runInstall(s.plan, s.values);
    }
  };

  useKeys((k) => {
    const s = screen;
    if (s.kind === "installing") return;
    if (s.kind === "done") {
      if (k.kind === "escape" || k.kind === "enter") setScreen({ kind: "list" });
      return;
    }
    if (s.kind === "form") return formKeys(s, k);
    if (s.kind === "warn") {
      if (k.kind === "escape") return setScreen({ kind: "detail", entry: s.entry, plan: { ok: true, plan: s.plan } });
      if (k.kind === "left" || k.kind === "right" || k.kind === "up" || k.kind === "down" || k.kind === "tab") return setScreen({ ...s, install: !s.install });
      if (k.kind === "enter") {
        if (s.install) afterWarning(s.entry, s.plan);
        else setScreen({ kind: "detail", entry: s.entry, plan: { ok: true, plan: s.plan } });
      }
      return;
    }
    if (s.kind === "prereq") {
      if (s.busy) return;
      if (k.kind === "escape") return setScreen({ kind: "detail", entry: s.entry, plan: { ok: true, plan: s.plan } });
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "w" && installer.canInstallRunner) {
        setScreen({ ...s, busy: true, note: undefined });
        installer.installRunner(s.plan.runner).then(
          (r) => {
            if (!alive.current) return;
            if (r.path) setScreen({ kind: "warn", entry: s.entry, plan: s.plan, install: false });
            else setScreen({ ...s, busy: false, note: r.message });
          },
          (e: unknown) => alive.current && setScreen({ ...s, busy: false, note: cleanText(e instanceof Error ? e.message : String(e), 300) }),
        );
      }
      return;
    }
    if (s.kind === "detail") {
      if (k.kind === "escape") return setScreen({ kind: "list" });
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "i" && s.plan.ok) startInstall(s.entry, s.plan.plan);
      return;
    }
    // the list
    if (k.kind === "escape") return onClose();
    const typed = query.trim() !== (searched ?? "").trim();
    if (k.kind === "enter") {
      const q = query.trim();
      if (typed || entries.length === 0) {
        if (q && Array.from(q).length < MIN_SEARCH) return setMessage({ text: `Type at least ${MIN_SEARCH} characters to search.`, tone: "warn" });
        return load(q, false);
      }
      const e = entries[at];
      if (e) setScreen({ kind: "detail", entry: e, plan: planInstall(e) });
      return;
    }
    if (k.kind === "up") return setAt(Math.max(0, at - 1));
    if (k.kind === "down" || k.kind === "pagedown") {
      const next = at + (k.kind === "down" ? 1 : maxRows);
      if (next >= entries.length && cursor && !loading) load(searched ?? "", true);
      return setAt(Math.min(Math.max(0, entries.length - 1), next));
    }
    if (k.kind === "pageup") return setAt(Math.max(0, at - maxRows));
    if (k.kind === "backspace") return setQuery(Array.from(query).slice(0, -1).join(""));
    if (k.kind === "clearline") return setQuery("");
    if (k.kind === "text") {
      const add = k.text.replace(/[\r\n\t]/g, "");
      if (query.length + add.length <= 100) setQuery(query + add);
    }
  }, active);

  const room = Math.max(10, width - 2);
  const lines: Line[] = [];
  const dimLine = (t: string) => lines.push([seg(truncate(t, room, g.ellipsis), { dim: true })]);
  const wrapped = (t: string, max: number, style: Partial<Line[number]> = {}) => {
    const rows = wrapLine([seg(t, style)], room - 2);
    for (const r of rows.slice(0, max)) lines.push([seg("  "), ...r]);
    if (rows.length > max) lines.push([seg(`  ${g.ellipsis}`, { dim: true })]);
  };
  const s = screen;
  const head = (keys: string) => lines.push([seg("MCP Registry", { bold: true }), seg(`  ${keys}`, { dim: true })]);

  if (s.kind === "list") {
    head("Type to search · Enter search/read · Up/Down choose · Esc back");
    lines.push([seg(`${g.marker} `, { bold: true }), seg(query), seg(" ", { inverse: true })]);
    if (loading && entries.length === 0) dimLine("  Searching the MCP Registry…");
    else if (!loading && searched !== undefined && entries.length === 0 && !message) dimLine("  No server matches.");
    const nameW = Math.min(36, Math.max(8, ...entries.map((e) => cleanText(e.server.name, 36).length)));
    const first = Math.max(0, Math.min(at - Math.floor(maxRows / 2), entries.length - maxRows));
    entries.slice(first, first + maxRows).forEach((e, i) => {
      const on = first + i === at;
      const name = cleanText(e.server.name, 60);
      const ver = cleanText(e.server.version, 16);
      const used = 2 + nameW + 2 + 10;
      lines.push([
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(name, nameW, g.ellipsis).padEnd(nameW), { bold: on }),
        seg(`  ${truncate(ver, 8, g.ellipsis).padEnd(8)}  `, { dim: true }),
        seg(truncate(cleanText(e.server.description, 300), Math.max(0, room - used), g.ellipsis), { dim: !on }),
      ]);
    });
    if (loading && entries.length > 0) dimLine("  Loading more…");
    else if (cursor && entries.length > 0) dimLine("  More below: Down past the end loads them.");
  } else if (s.kind === "detail") {
    const e = s.entry.server;
    head(s.plan.ok ? "i install · Esc back" : "Esc back");
    lines.push([seg(truncate(cleanText(e.title || e.name, 80), room, g.ellipsis), { bold: true }), seg(truncate(`  ${cleanText(e.version, 20)}`, 24, g.ellipsis), { dim: true })]);
    if (e.title) dimLine(`  ${cleanText(e.name, 200)}`);
    if (e.description) wrapped(cleanText(e.description, 1000), 5);
    if (e.repository) dimLine(`  repository  ${cleanText(e.repository, 200)}`);
    else if (e.websiteUrl) dimLine(`  website     ${cleanText(e.websiteUrl, 200)}`);
    if (s.entry.status && s.entry.status !== "active") lines.push([seg(truncate(`  status      ${cleanText(s.entry.status, 20)}`, room, g.ellipsis), { role: "warning" })]);
    if (s.plan.ok) {
      const p = s.plan.plan;
      lines.push([seg(truncate(`  installs    ${p.runner} ${p.pinned} (from ${p.source})`, room, g.ellipsis))]);
      if (p.fields.length) dimLine(`  asks for    ${p.fields.map((f) => f.label + (f.secret ? " (secret)" : "")).join(", ")}`);
    } else lines.push([statusMark("warn", g), seg(truncate(`Not installable: ${s.plan.reason}`, room - 2, g.ellipsis), { role: "warning" })]);
  } else if (s.kind === "prereq") {
    const w = WINGET[s.plan.runner];
    head(s.busy ? "" : `${installer.canInstallRunner ? "w install with winget · " : ""}Esc back`);
    lines.push([statusMark("warn", g), seg(truncate(`${s.plan.runner} wasn't found: ${s.plan.title} needs ${w.label}.`, room - 2, g.ellipsis), { role: "warning" })]);
    if (installer.canInstallRunner) wrapped(`w runs "${w.command}" through the shell tool, which asks first. Afterwards ZeeChat looks for ${s.plan.runner} again.`, 3, { dim: true });
    else wrapped(`Install ${w.label} (${w.command}), then open a new terminal.`, 3, { dim: true });
    if (s.busy) dimLine(replyRunning ? "  Waiting for the reply to finish…" : `  Installing ${w.label}…`);
    if (s.note) wrapped(s.note, 3, { role: "warning" });
  } else if (s.kind === "warn") {
    head("Left/Right choose · Enter confirm · Esc back");
    lines.push([seg(truncate(`Install ${s.plan.title} (${s.plan.pinned})?`, room, g.ellipsis), { bold: true })]);
    const rows = wrapLine([seg(installWarning(RUNNER_SOURCE[s.plan.runner]), { role: "warning" })], room - 2);
    for (const r of rows) lines.push([seg("  "), ...r]);
    lines.push([seg(truncate(`  ${s.plan.repository ?? "No repository link given."}`, room, g.ellipsis), { dim: !s.plan.repository })]);
    const preview = installPreview(s.plan);
    wrapped(`command  ${preview.command}`, 3);
    for (const e of preview.env.slice(0, 8)) lines.push([seg(truncate(`  env      ${e}`, room, g.ellipsis))]);
    if (preview.env.length > 8) dimLine(`  env      … and ${preview.env.length - 8} more`);
    lines.push([
      seg("  "),
      seg(" Cancel ", s.install ? { dim: true } : { inverse: true, bold: true }),
      seg("  "),
      seg(" Install ", s.install ? { inverse: true, bold: true, role: "warning" } : { dim: true }),
    ]);
  } else if (s.kind === "form") {
    head("Up/Down field · Left/Right choice · Enter next/install · Esc cancel");
    lines.push([seg(truncate(`${s.plan.title}: settings`, room, g.ellipsis), { bold: true })]);
    const labelW = Math.min(28, Math.max(...s.plan.fields.map((f) => f.label.length)) + 2);
    const firstField = Math.max(0, Math.min(s.at - Math.floor(maxRows / 2), s.plan.fields.length - maxRows));
    s.plan.fields.slice(firstField, firstField + maxRows).forEach((f: InstallField, i) => {
      const on = firstField + i === s.at;
      const v = s.values[f.key] ?? "";
      const shown = f.secret ? (v ? `${"•".repeat(Math.min(v.length, 16))} (${v.length})` : "") : cleanText(v, 200);
      const hint = f.choices && !f.secret ? `  ‹ ${f.choices.map((c) => cleanText(c, 20)).join(" | ")} ›` : f.secret ? "  secret, stored in Credential Manager" : "";
      lines.push([
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(`${f.label}${f.required ? "*" : ""}`, labelW, g.ellipsis).padEnd(labelW), { bold: on }),
        seg(truncate(shown, Math.max(4, room - labelW - 4), g.ellipsis)),
        ...(on ? [seg(" ", { inverse: true })] : []),
        seg(truncate(hint, Math.max(0, room - labelW - 4 - shown.length), g.ellipsis), { dim: true }),
      ]);
    });
    const f = s.plan.fields[s.at];
    if (f?.description) wrapped(f.description, 2, { dim: true });
    dimLine("  * required; optional ones can be left blank.");
    if (s.error) lines.push([statusMark("warn", g), seg(truncate(s.error, room - 2, g.ellipsis), { role: "warning" })]);
  } else if (s.kind === "installing") {
    head("");
    dimLine(`  Installing ${s.plan.title} (${s.plan.pinned})…`);
  } else {
    head("Enter or Esc back");
    const t = cleanText(s.text, 600);
    if (s.tone === "info") wrapped(t, 4);
    else {
      const rows = wrapLine([seg(t, { role: s.tone === "error" ? "error" : "warning" })], room - 2);
      rows.slice(0, 4).forEach((r, i) => lines.push(i === 0 ? [statusMark(s.tone === "error" ? "error" : "warn", g), ...r] : [seg("  "), ...r]));
    }
    if (s.reason) for (const r of s.reason.split("\n").slice(0, 6)) lines.push([seg(truncate(`  ${cleanText(r, 300)}`, room, g.ellipsis), { role: "error" })]);
  }

  if (message && s.kind === "list") {
    const t = truncate(message.text, room - 2, g.ellipsis);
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
