// `/mcp`: the MCP servers of this session, one row each (name, where it comes from, state, tool
// count). Up/Down choose, Enter shows the details, `r` restarts, `s` starts or stops, `d` removes a
// server from your settings file (after a y/n), `/` filters by name, `b` browses the registry (when
// offered), `u` in a pinned server's details updates it to the registry's newer version (after the
// install warning, its repository link and old → new version, y/n with No the default), Esc
// closes. Desktop servers are managed in the desktop app. A server starts and stops at once, but
// its tools reach the agent only from the next /new.

import { Box } from "ink";
import { useEffect, useRef, useState } from "react";
import type { McpState, McpStatus } from "../mcp/control";
import { installWarning } from "../mcp/install";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, statusMark, truncate, wrapLine, type Line } from "./lines";
import { useGlyphs, type Role } from "./theme";

/** The part of McpControl the screen uses. */
export interface McpManager {
  list(): McpStatus[];
  subscribe(fn: () => void): () => void;
  start(name: string): Promise<McpStatus>;
  stop(name: string): Promise<McpStatus>;
  restart(name: string): Promise<McpStatus>;
  remove(name: string): Promise<void>;
}

/** "Update to <version>" for pinned settings servers (McpUpdates). */
export interface McpUpdater {
  /**
   * The registry's newer version (the pinned one, where it is downloaded from, its repository link,
   * and whether it needs a reinstall for new settings), or undefined.
   */
  check(name: string): Promise<UpdateInfo | undefined>;
  apply(name: string, version: string): Promise<unknown>;
}

export interface UpdateInfo {
  version: string;
  from: string;
  source: "npm" | "PyPI";
  repository?: string;
  needsReinstall?: boolean;
}

export interface McpViewProps {
  control: McpManager;
  /** Opens the registry browser; its key is offered only when this is given. */
  browse?(): void;
  /** Offers `u` (update to the registry's newer version) in a settings server's details. */
  updates?: McpUpdater;
  onClose?(): void;
  /** Called once per successful change with the notice for the transcript. */
  onNotice?(text: string): void;
  width?: number;
  maxRows?: number;
  onRows?(rows: number): void;
}

export const MCP_CHANGE_NOTICE = "MCP changes reach the agent from the next /new.";
const DESKTOP_NOTICE = "Manage in the desktop app";
const STATE_ROLE: Record<McpState, Role | undefined> = { running: "success", failed: "error", starting: "warning", off: undefined };

export function McpView({ control, browse, updates, onClose, onNotice, width = 80, maxRows = 10, onRows }: McpViewProps) {
  const g = useGlyphs();
  const [, bump] = useState(0);
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [selName, setSelName] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState(false);
  const [confirm, setConfirm] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<{ text: string; tone: "warn" | "error" | "info" } | undefined>(undefined);

  const pending = useRef(new Set<string>());
  const seq = useRef(0);

  useEffect(() => control.subscribe(() => bump((n) => n + 1)), [control]);

  const all = control.list();
  const q = filter.trim().toLowerCase();
  const shown = q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  const found = shown.findIndex((s) => s.name === selName);
  const at = found >= 0 ? found : 0;
  const cur = shown[at];
  /** The newer registry version for the server whose details are open. */
  const [update, setUpdate] = useState<({ name: string } & UpdateInfo) | undefined>(undefined);
  /** The update waiting for y/n (new code runs with your settings and secrets: the install warning again). */
  const [confirmUpdate, setConfirmUpdate] = useState<({ name: string } & UpdateInfo) | undefined>(undefined);
  const detailName = detail && cur?.origin === "settings" ? cur.name : undefined;
  useEffect(() => {
    setUpdate(undefined);
    if (!detailName || !updates) return;
    let live = true;
    updates.check(detailName).then(
      (v) => {
        if (live && v) setUpdate({ name: detailName, ...v });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [detailName, updates]);
  const offer = update && update.name === detailName ? update : undefined;

  const move = (i: number) => {
    setMessage(undefined);
    setSelName(shown[Math.max(0, Math.min(shown.length - 1, i))]?.name);
  };

  const act = (what: string, run: () => Promise<unknown>, done: string, name: string) => {
    const n = clean(name);
    if (pending.current.has(name)) return setMessage({ text: `${n} is still busy.`, tone: "warn" });
    pending.current.add(name);
    const mine = ++seq.current;
    setMessage({ text: `${what} ${n}...`, tone: "info" });
    const show = (m: { text: string; tone: "warn" | "error" | "info" }) => {
      if (mine === seq.current) setMessage(m);
    };
    // A synchronous throw is a failure like any other (so `pending` is always cleared).
    let running: Promise<unknown>;
    try {
      running = run();
    } catch (e) {
      running = Promise.reject(e);
    }
    running.then(
      () => {
        pending.current.delete(name);
        show({ text: `${done} ${MCP_CHANGE_NOTICE}`, tone: "info" });
        onNotice?.(MCP_CHANGE_NOTICE);
      },
      (e: unknown) => {
        pending.current.delete(name);
        show({ text: `Couldn't ${what.toLowerCase()} ${n}: ${clean(e instanceof Error ? e.message : String(e))}`, tone: "error" });
      },
    );
  };

  useKeys((k) => {
    if (confirmUpdate !== undefined) {
      // Only `y` updates; anything else (n, Enter, Esc) cancels: the default is No.
      const o = confirmUpdate;
      setConfirmUpdate(undefined);
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "y" && updates) {
        act("Updating", () => updates.apply(o.name, o.version), `Updated ${clean(o.name)} to ${clean(o.version)}.`, o.name);
        setUpdate(undefined);
      } else setMessage({ text: `Update of ${clean(o.name)} cancelled.`, tone: "info" });
      return;
    }
    if (confirm !== undefined) {
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "y") {
        const n = confirm;
        act("Removing", () => control.remove(n), `Removed ${clean(n)}.`, n);
      }
      setConfirm(undefined);
      return;
    }
    if (k.kind === "escape") {
      if (detail) setDetail(false);
      else if (filtering || filter) {
        setFiltering(false);
        setFilter("");
      } else onClose?.();
      return;
    }
    if (k.kind === "up") move(at - 1);
    else if (k.kind === "down" || k.kind === "tab") move(at + 1);
    else if (k.kind === "pageup") move(at - maxRows);
    else if (k.kind === "pagedown") move(at + maxRows);
    else if (k.kind === "enter") {
      setFiltering(false);
      if (cur) setDetail(true);
    } else if (k.kind === "backspace") {
      if (filtering) {
        setMessage(undefined);
        setFilter(Array.from(filter).slice(0, -1).join(""));
      }
    } else if (k.kind === "text" && !k.paste) {
      if (filtering) {
        setMessage(undefined);
        setFilter(filter + k.text.replace(/\n/g, ""));
        return;
      }
      const c = k.text.toLowerCase();
      if (k.text === "/") setFiltering(true);
      else if (c === "b" && browse) browse();
      else if (c === "u" && offer && !offer.needsReinstall && updates) {
        setMessage(undefined);
        setConfirmUpdate(offer);
      }
      else if (cur && (c === "r" || c === "s" || c === "d")) {
        if (cur.origin === "desktop") return setMessage({ text: `${DESKTOP_NOTICE}.`, tone: "warn" });
        const n = cur.name;
        const label = clean(n);
        if (c === "r") act("Restarting", () => control.restart(n), `Restarted ${label}.`, n);
        else if (c === "s") {
          if (cur.state === "running" || cur.state === "starting") act("Stopping", () => control.stop(n), `Stopped ${label}.`, n);
          else act("Starting", () => control.start(n), `Started ${label}.`, n);
        } else setConfirm(n);
      }
    }
  });

  const room = Math.max(10, width - 2);
  const keys = `Up/Down choose · Enter details · r restart · s start/stop · d remove · / filter${browse ? " · b browse" : ""} · Esc close`;
  const lines: Line[] = [[seg("MCP servers", { bold: true }), seg(`  ${keys}`, { dim: true })]];
  if (filtering || filter) lines.push([seg(`${g.marker} `, { bold: true }), seg(filter), ...(filtering ? [seg(" ", { inverse: true })] : [])]);

  if (detail && cur) {
    const role = STATE_ROLE[cur.state];
    lines.push([seg(truncate(clean(cur.name), room, g.ellipsis), { bold: true }), seg(`  ${cur.origin}`, { dim: true })]);
    lines.push([seg("  state    "), seg(cur.state, { ...(role ? { role } : { dim: true }), bold: true, marker: true })]);
    lines.push([seg(`  tools    ${cur.tools}`)]);
    lines.push([seg(truncate(`  command  ${clean(cur.command).replace(/\n/g, " ")}`, room, g.ellipsis))]);
    if (offer?.needsReinstall) {
      lines.push([seg(truncate(`  update   ${clean(offer.version)} needs reinstall: it asks for new settings (remove this one, then b browse to install it)`, room, g.ellipsis), { role: "warning" })]);
    } else if (offer) lines.push([seg(truncate(`  u        Update to ${clean(offer.version)}`, room, g.ellipsis), { role: "accent" })]);
    if (cur.reason) {
      for (const r of clean(cur.reason).split("\n").slice(0, 6)) lines.push([seg(truncate(`  ${r}`, room, g.ellipsis), { role: cur.state === "failed" ? "error" : "warning" })]);
    }
    if (cur.origin === "desktop") lines.push([seg(`  ${DESKTOP_NOTICE}.`, { dim: true })]);
  } else {
    if (all.length === 0) lines.push([seg("  No MCP servers are set up.", { dim: true })]);
    else if (shown.length === 0) lines.push([seg("  No server matches.", { dim: true })]);
    const nameW = Math.min(24, Math.max(4, ...shown.map((s) => clean(s.name).length)));
    const first = Math.max(0, Math.min(at - Math.floor(maxRows / 2), shown.length - maxRows));
    shown.slice(first, first + maxRows).forEach((s, i) => {
      const on = first + i === at;
      const role = STATE_ROLE[s.state];
      lines.push([
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(clean(s.name).replace(/\n/g, " "), nameW, g.ellipsis).padEnd(nameW), { bold: on }),
        seg(`  ${s.origin.padEnd(8)}  `, { dim: true }),
        seg(s.state.padEnd(8), { ...(role ? { role } : { dim: true }), bold: on, marker: true }),
        seg(`  ${s.tools} ${s.tools === 1 ? "tool" : "tools"}`, { dim: true }),
      ]);
    });
    if (cur?.reason) {
      const first1 = clean(cur.reason).split("\n")[0] ?? "";
      lines.push([seg(truncate(`  ${first1}`, room, g.ellipsis), { role: cur.state === "failed" ? "error" : "warning" })]);
    }
    if (cur?.origin === "desktop") lines.push([seg(`  ${DESKTOP_NOTICE}.`, { dim: true })]);
  }

  if (confirmUpdate !== undefined) {
    const o = confirmUpdate;
    lines.push([statusMark("warn", g), seg(truncate(`Update ${clean(o.name)} from ${clean(o.from)} to ${clean(o.version)}?`, width - 2, g.ellipsis), { role: "warning", bold: true })]);
    for (const r of wrapLine([seg(installWarning(o.source), { role: "warning" })], room - 2)) lines.push([seg("  "), ...r]);
    lines.push([seg(truncate(`  ${o.repository ? clean(o.repository) : "No repository link given."}`, room, g.ellipsis), { dim: !o.repository })]);
    lines.push([seg("  y update · n cancel (default)", { dim: true })]);
  } else if (confirm !== undefined) lines.push([statusMark("warn", g), seg(truncate(`Remove "${clean(confirm)}" from your settings? y/n`, width - 2, g.ellipsis), { role: "warning" })]);
  else if (message) {
    const t = truncate(clean(message.text).replace(/\n/g, " "), width - 2, g.ellipsis);
    lines.push(
      message.tone === "info"
        ? [seg("  "), seg(t, { dim: true })]
        : [statusMark(message.tone === "error" ? "error" : "warn", g), seg(t, { role: message.tone === "error" ? "error" : "warning" })],
    );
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
