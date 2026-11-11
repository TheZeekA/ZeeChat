// `/git`: the repository panel. Read-only rows (branch and upstream, remotes, changes, the last
// commit, who commits), then quick-action keys; each action closes the panel and is carried out by
// the screen (through the session's shell tool, so it asks like the agent's own commands, or as a
// prompt to the agent). The plan agent may look but not change anything. Esc closes.

import { Box } from "ink";
import { useEffect, useState } from "react";
import { BUSY_TEXT, PLAN_REFUSAL, pickRemote, pullCommand, pushCommand, quoteProblem, validateRemoteUrl, validateUserField } from "../git/actions";
import type { ShellFamily } from "../permissions/gate";
import { REFUSED_TEXT, type GitPanelInfo, type GitRemote } from "../git/info";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, statusMark, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

export type GitAction =
  | { kind: "commit" }
  | { kind: "push" }
  | { kind: "pull" }
  | { kind: "connect"; url: string }
  | { kind: "init" }
  | { kind: "user"; name: string; email: string; global: boolean }
  | { kind: "check"; remote: GitRemote }
  | { kind: "reconnect"; remote: GitRemote }
  | { kind: "gitignore" };

export interface GitViewProps {
  /** undefined while it is being read. */
  info: GitPanelInfo | undefined;
  /** The plan agent is in use: changing actions are refused. */
  plan?: boolean;
  /** The session's shell (typed values are quoted for it; default PowerShell). */
  shellFamily?: ShellFamily;
  /** A reply is running: actions that run commands or send prompts wait. */
  busy?: boolean;
  /** After `i`: offer to have the agent write a .gitignore. */
  offer?: "gitignore";
  width: number;
  onAction(a: GitAction): void;
  onClose(): void;
  onRows?(rows: number): void;
}

type Mode =
  | { kind: "keys" }
  | { kind: "url"; text: string }
  | { kind: "name"; text: string }
  | { kind: "email"; name: string; text: string }
  | { kind: "scope"; name: string; email: string };

const CHANGING = new Set(["c", "p", "l", "r", "i", "u", "s"]);

/** The action keys the panel offers for `info` (in order), each with its label. */
export function actionKeys(info: GitPanelInfo | undefined, family: ShellFamily = "powershell"): Array<[string, string]> {
  if (!info || info.kind === "refused") return [];
  if (info.kind === "none") return [["i", "start a repository"], ["u", "name/email"]];
  const out: Array<[string, string]> = [];
  const ch = info.changes;
  if (ch && ch.staged + ch.unstaged + ch.untracked > 0) out.push(["c", "commit"]);
  // Push, pull and sign-in run git through the shell tool, without the panel's hardening: not
  // where the repository could make that git run programs (info.shellRisk).
  const shellOk = !info.shellRisk;
  if (shellOk && "command" in pushCommand(info, family)) out.push(["p", "push"]);
  if (shellOk && "command" in pullCommand(info)) out.push(["l", "pull"]);
  out.push(["r", info.remotes?.some((r) => r.name === "origin") ? "change origin" : "connect"]);
  out.push(["u", "name/email"]);
  if (pickRemote(info)) {
    out.push(["k", "check connection"]);
    if (shellOk) out.push(["s", "sign in again"]);
  }
  return out;
}

export function GitView({ info, plan = false, shellFamily = "powershell", busy = false, offer, width, onAction, onClose, onRows }: GitViewProps) {
  const g = useGlyphs();
  const [mode, setMode] = useState<Mode>({ kind: "keys" });
  const [message, setMessage] = useState<string | undefined>(undefined);
  const repo = info?.kind === "repo" ? info : undefined;

  const act = (a: GitAction) => onAction(a);

  const press = (key: string) => {
    if (!info) return;
    if (info.kind === "refused") return;
    if (!actionKeys(info, shellFamily).some(([k]) => k === key)) {
      if (repo?.shellRisk && (key === "p" || key === "l" || key === "s")) setMessage(`Push, pull and sign-in are off here: ${repo.shellRisk}. Use your own git tool.`);
      else if (key === "c" && repo) setMessage("Nothing to commit.");
      else if (key === "p") {
        const r = pushCommand(info, shellFamily);
        if ("error" in r) setMessage(r.error);
      } else if (key === "l") {
        const r = pullCommand(info);
        if ("error" in r) setMessage(r.error);
      } else if (key === "i" && repo) setMessage("This folder is already a repository.");
      else if ((key === "k" || key === "s") && repo) setMessage("No remote yet: press r to connect a repository.");
      return;
    }
    if (plan && CHANGING.has(key)) return setMessage(PLAN_REFUSAL);
    // The connection check runs its own read-only git, not the session's shell.
    if (busy && key !== "k") return setMessage(BUSY_TEXT);
    const remote = pickRemote(info);
    switch (key) {
      case "c":
        return act({ kind: "commit" });
      case "p":
        return act({ kind: "push" });
      case "l":
        return act({ kind: "pull" });
      case "i":
        return act({ kind: "init" });
      case "k":
        return remote && act({ kind: "check", remote });
      case "s":
        return remote && act({ kind: "reconnect", remote });
      case "r":
        setMessage(undefined);
        return setMode({ kind: "url", text: "" });
      case "u":
        setMessage(undefined);
        return setMode({ kind: "name", text: repo?.user?.name ?? "" });
    }
  };

  const submit = () => {
    if (mode.kind === "url") {
      const err = validateRemoteUrl(mode.text) ?? quoteProblem(shellFamily, mode.text);
      if (err) return setMessage(err);
      return act({ kind: "connect", url: mode.text.trim() });
    }
    if (mode.kind === "name") {
      const err = validateUserField("name", mode.text) ?? quoteProblem(shellFamily, mode.text);
      if (err) return setMessage(err);
      setMessage(undefined);
      return setMode({ kind: "email", name: mode.text.trim(), text: repo?.user?.email ?? "" });
    }
    if (mode.kind === "email") {
      const err = validateUserField("email", mode.text) ?? quoteProblem(shellFamily, mode.text);
      if (err) return setMessage(err);
      setMessage(undefined);
      // Outside a repository there is only the global config.
      if (!repo) return act({ kind: "user", name: mode.name, email: mode.text.trim(), global: true });
      return setMode({ kind: "scope", name: mode.name, email: mode.text.trim() });
    }
  };

  useKeys((k) => {
    if (offer === "gitignore") {
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "y") act({ kind: "gitignore" });
      else if (k.kind === "escape" || (k.kind === "text" && !k.paste && k.text.toLowerCase() === "n")) onClose();
      return;
    }
    if (mode.kind === "scope") {
      if (k.kind === "escape") return setMode({ kind: "keys" });
      if (k.kind !== "text" || k.paste) return;
      const t = k.text.toLowerCase();
      if (t === "r" || t === "g") act({ kind: "user", name: mode.name, email: mode.email, global: t === "g" });
      return;
    }
    if (mode.kind !== "keys") {
      if (k.kind === "escape") {
        setMessage(undefined);
        return setMode({ kind: "keys" });
      }
      if (k.kind === "enter") return submit();
      if (k.kind === "backspace") return setMode({ ...mode, text: Array.from(mode.text).slice(0, -1).join("") });
      if (k.kind === "clearline") return setMode({ ...mode, text: "" });
      // Typed or pasted text, on one line; what can't be in a value is caught on Enter.
      if (k.kind === "text") return setMode({ ...mode, text: (mode.text + k.text.replace(/[\r\n]+/g, "")).slice(0, 400) });
      return;
    }
    if (k.kind === "escape") return onClose();
    if (k.kind === "text" && !k.paste && k.text.length === 1) {
      setMessage(undefined);
      press(k.text.toLowerCase());
    }
  });

  const room = Math.max(10, width - 2);
  const cut = (s: string, w = room) => truncate(clean(s), Math.max(4, w), g.ellipsis);
  const row = (label: string, value: Line): Line => [seg(`${g.vbar} `, { role: "border" }), seg(label.padEnd(8), { dim: true }), ...value];
  const unknown: Line = [seg("unknown", { dim: true })];

  const lines: Line[] = [];
  const where = info ? (info.kind === "repo" ? info.top : info.folder) : "";
  lines.push([seg(`${g.boxTop}${g.rule} `, { role: "border" }), seg("Git", { bold: true }), seg(`  ${cut(where, room - 8)}`, { dim: true })]);

  if (!info) lines.push(row("", [seg("Reading the repository…", { dim: true })]));
  else if (info.kind === "refused") {
    lines.push(row("", [statusMark("warn", g), seg(cut(REFUSED_TEXT, room - 12), { role: "warning" })]));
    lines.push(row("", [seg(cut(`(${info.reason})`, room - 10), { dim: true })]));
  } else if (info.kind === "none") {
    lines.push(row("", [seg("This folder isn't a git repository.")]));
  } else {
    const r = info;
    // Branch  main  ↑2 ↓1 (origin/main)
    if (r.branch === undefined) lines.push(row("Branch", unknown));
    else {
      const parts: Line = [seg(cut(r.branch, 40), { bold: true })];
      if (r.detached) parts.push(seg("  (detached)", { dim: true }));
      else if (r.upstream) {
        const ab = [r.ahead ? `${g.up}${r.ahead}` : "", r.behind ? `${g.down}${r.behind}` : ""].filter(Boolean).join(" ");
        if (ab) parts.push(seg(`  ${ab}`, { role: "warning" }));
        parts.push(seg(`  (${cut(r.upstream, 40)})`, { dim: true }));
      } else parts.push(seg("  (no upstream)", { dim: true }));
      lines.push(row("Branch", parts));
    }
    // Remote  origin  https://github.com/…
    if (r.remotes === undefined) lines.push(row("Remote", unknown));
    else if (!r.remotes.length) lines.push(row("Remote", [seg("none — press r to connect a repository", { dim: true })]));
    else r.remotes.forEach((m, i) => lines.push(row(i === 0 ? "Remote" : "", [seg(cut(m.name, 20)), seg(`  ${cut(m.url, room - 12 - Math.min(20, m.name.length))}`, { dim: true })])));
    // Changes 3 changed · 1 staged · 2 untracked
    if (!r.changes) lines.push(row("Changes", unknown));
    else {
      const { staged, unstaged, untracked } = r.changes;
      const text = staged + unstaged + untracked === 0 ? "clean" : `${unstaged} changed · ${staged} staged · ${untracked} untracked`;
      lines.push(row("Changes", [seg(text)]));
    }
    // Last    a1b2c3d  fix: … (2h ago)
    if (r.lastCommit === undefined) lines.push(row("Last", unknown));
    else if (r.lastCommit === null) lines.push(row("Last", [seg("no commits yet", { dim: true })]));
    else {
      const c = r.lastCommit;
      const tail = ` (${c.age})`;
      lines.push(row("Last", [seg(c.hash7, { role: "accent" }), seg(`  ${cut(c.subject, room - 20 - tail.length)}`), seg(tail, { dim: true })]));
    }
    // You     ZeeKa <me@x>  (global)
    if (!r.user) lines.push(row("You", unknown));
    else if (r.user.scope === "unset") lines.push(row("You", [seg("not set — press u to set your name and email", { role: "warning" })]));
    else {
      const who = [r.user.name ?? "(no name)", r.user.email ? `<${r.user.email}>` : "(no email)"].join(" ");
      lines.push(row("You", [seg(cut(who, room - 22)), seg(`  (${r.user.scope === "repo" ? "this repository" : "global"})`, { dim: true })]));
    }
  }

  // The input, question or keys line.
  if (offer === "gitignore") lines.push(row("", [seg("Repository started. Have the agent write a .gitignore? ", { bold: true }), seg("y/n", { dim: true })]));
  else if (mode.kind === "url") {
    const replaces = repo?.remotes?.some((m) => m.name === "origin");
    lines.push(row("", [seg(replaces ? "New URL for origin (git remote set-url): " : "Repository URL (git remote add origin): ", { bold: true })]));
    lines.push(row("", [seg(`${g.marker} `, { bold: true }), seg(cut(mode.text, room - 6)), seg(" ", { inverse: true })]));
    lines.push(row("", [seg("https://…, ssh://… or git@host:path · Enter connect · Esc back", { dim: true })]));
  } else if (mode.kind === "name" || mode.kind === "email") {
    lines.push(row("", [seg(mode.kind === "name" ? "Your name (for commits): " : "Your email (for commits): ", { bold: true })]));
    lines.push(row("", [seg(`${g.marker} `, { bold: true }), seg(cut(mode.text, room - 6)), seg(" ", { inverse: true })]));
    lines.push(row("", [seg("Enter next · Esc back", { dim: true })]));
  } else if (mode.kind === "scope") {
    lines.push(row("", [seg("For this repository or all repositories (global)? ", { bold: true }), seg("r this one · g global · Esc back", { dim: true })]));
  } else {
    // As many keys per row as fit; the rest on the next.
    if (repo?.shellRisk) lines.push(row("", [seg(cut(`Push, pull and sign-in are off: ${repo.shellRisk}.`, room - 10), { dim: true })]));
    const items = [...actionKeys(info, shellFamily).map(([k, l]) => `${k} ${l}`), "Esc close"];
    const fit = Math.max(20, room - 10);
    let cur = "";
    for (const it of items) {
      const next = cur ? `${cur} · ${it}` : it;
      if (cur && next.length > fit) {
        lines.push(row("", [seg(cut(cur, fit), { dim: true })]));
        cur = it;
      } else cur = next;
    }
    if (cur) lines.push(row("", [seg(cut(cur, fit), { dim: true })]));
  }
  if (message) lines.push(row("", [statusMark("warn", g), seg(cut(message, room - 12), { role: "warning" })]));
  lines.push([seg(`${g.boxBottom}${g.rule.repeat(Math.max(1, Math.min(room, 40)))}`, { role: "border" })]);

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
