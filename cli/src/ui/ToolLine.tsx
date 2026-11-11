// One line per tool call: `● <tool> <target> … <short result>`, the icon by state and the result
// right-aligned. Edits and writes expand (Tab on the focused line) to their diff, rebuilt from the
// call's arguments; shell commands expand to the start of their output.

import type { Part } from "../../../src/engine/types";
import { makeDiff } from "../tools/diff";
import { addedLines, diffLines, type DiffStyle } from "./Diff";
import { langForPath } from "./highlight";
import { StyledLines, clean, seg, textWidth, truncate, type Line, type Seg } from "./lines";
import { spinnerFrame } from "./Spinner";
import { GLYPHS, useGlyphs, type Glyphs, type Role } from "./theme";

export type ToolCall = Extract<Part, { type: "tool_call" }>;

export interface ToolSummary {
  name: string;
  target: string;
  result: string;
  tone?: "error" | "warn" | "dim";
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const firstLine = (s: string) => s.split(/\r?\n/, 1)[0] ?? "";
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function target(call: ToolCall, g: Glyphs): string {
  const a = call.args ?? {};
  switch (call.name) {
    case "read":
    case "edit":
    case "write":
      return str(a.path);
    case "list":
      return str(a.path) || ".";
    case "glob":
      return str(a.path) ? `${str(a.pattern)} in ${str(a.path)}` : str(a.pattern);
    case "grep":
      return `"${str(a.pattern)}"` + (str(a.path) ? ` in ${str(a.path)}` : "");
    case "shell":
      return firstLine(str(a.command)) + (str(a.command).includes("\n") ? ` ${g.ellipsis}` : "");
    default: {
      let json = "";
      try {
        json = JSON.stringify(a) ?? "";
      } catch {
        /* unprintable */
      }
      return json === "{}" ? "" : json;
    }
  }
}

/** Rows of output (not counting a trailing "(showing …)" note). */
function rowCount(result: string): number {
  const body = result.replace(/\n\n\([^\n]*\)\s*$/, "");
  return body === "" ? 0 : body.split("\n").length;
}

function shortResult(call: ToolCall, g: Glyphs): Pick<ToolSummary, "result" | "tone"> {
  if (call.status === "pending" || call.status === "running" || call.result === undefined) return { result: g.ellipsis, tone: "dim" };
  if (call.status === "skipped") return { result: "skipped", tone: "dim" };
  const r = call.result;
  if (r.startsWith("The user declined")) return { result: "declined", tone: "warn" };
  if (r === "The user stopped the turn." || r === "Stopped by the user") return { result: "stopped", tone: "warn" };
  if (r.startsWith("Error: ")) return { result: truncate(firstLine(r.slice(7)), 60, g.ellipsis), tone: "error" };
  if (call.status === "error") return { result: truncate(firstLine(r), 60, g.ellipsis), tone: "error" };
  switch (call.name) {
    case "read": {
      if (r === "(empty file)") return { result: "empty" };
      const m = /\(showing lines (\d+)–(\d+) of (\d+)\)\s*$/.exec(r);
      if (m) return { result: `${Number(m[2]) - Number(m[1]) + 1} of ${m[3]} lines` };
      return { result: plural(rowCount(r), "line") };
    }
    case "list":
      return { result: r === "(empty folder)" ? "empty" : plural(rowCount(r), "entry", "entries") };
    case "glob":
      return { result: r === "No files found." ? "0 files" : plural(rowCount(r), "file") };
    case "grep":
      return { result: r === "No matches found." ? "0 matches" : plural(rowCount(r), "match", "matches") };
    case "edit":
    case "write": {
      const counts = /: \+(\d+) −(\d+) lines$/.exec(r);
      if (counts) return { result: `+${counts[1]} ${g.minus}${counts[2]}` };
      const created = /^Created .* \((\d+) lines?\)$/.exec(r);
      if (created) return { result: `+${created[1]} new` };
      if (r.startsWith("No change")) return { result: "no change", tone: "dim" };
      return { result: truncate(firstLine(r), 60, g.ellipsis) };
    }
    case "shell": {
      const head = firstLine(r);
      const exit = /^Exit code: (-?\d+)$/.exec(head);
      if (exit) return exit[1] === "0" ? { result: "exit 0" } : { result: `exit ${exit[1]}`, tone: "error" };
      if (head.startsWith("Timed out")) return { result: "timed out", tone: "error" };
      return { result: truncate(head, 60, g.ellipsis) };
    }
    default:
      return { result: plural(rowCount(r), "line") };
  }
}

export function toolSummary(call: ToolCall, g: Glyphs = GLYPHS.fancy): ToolSummary {
  return { name: call.name, target: target(call, g), ...shortResult(call, g) };
}

const TONE: Record<NonNullable<ToolSummary["tone"]>, { role?: Role; marker?: boolean; dim?: boolean }> = {
  // The short result word is itself the status marker: it keeps its colour when status text is plain.
  error: { role: "error", marker: true },
  warn: { role: "warning", marker: true },
  dim: { dim: true },
};

export interface ToolLineOpts {
  /** Seconds a shell command has run (running) or took (done). */
  elapsed?: number;
  /** The spinner's frame while running. */
  frame?: number;
  /** The block has the focus marker (Up/Down; Tab opens it). */
  focused?: boolean;
  /** `tui.diff_style` for an edit's diff (split only on wide screens). */
  diffStyle?: DiffStyle;
  /** Set to true when the diff's code colours are still on their way (the entry is drawn again then). */
  pending?: { value: boolean };
}

const running = (call: ToolCall) => call.status === "running" || call.status === "pending";

/** The state icon: spinner while running, `●` done, `✗` failed, `⊘` declined, stopped or skipped. */
function icon(call: ToolCall, s: ToolSummary, g: Glyphs, frame: number): Seg {
  if (running(call)) return seg(spinnerFrame(frame, g), { role: "tool" });
  if (s.tone === "error") return seg(g.fail, { role: "error", bold: true, marker: true });
  if (s.tone === "warn" || call.status === "skipped") return seg(g.denied, { role: "warning", marker: true });
  return seg(g.bullet, { role: "success", marker: true });
}

/** Whether Tab opens anything under the call's line (a diff, or a command's output). */
export function canExpand(call: ToolCall): boolean {
  if (call.status !== "done" || call.result === undefined) return false;
  const tone = toolSummary(call).tone;
  if (tone === "warn" || tone === "error") return false;
  const a = call.args ?? {};
  if (call.name === "edit") return typeof a.old_string === "string" && typeof a.new_string === "string";
  if (call.name === "write") return typeof a.content === "string";
  return call.name === "shell" && call.result.includes("\n");
}

/**
 * Lines for one tool call: `<icon> <name> <target> … <result>` filling `width` (the result
 * right-aligned), then (expanded) its diff or output.
 */
export function toolLines(call: ToolCall, expanded = false, width = 100, g: Glyphs = GLYPHS.fancy, opts: ToolLineOpts = {}): Line[] {
  const s = toolSummary(call, g);
  let result = s.result;
  if (call.name === "shell" && opts.elapsed !== undefined) {
    if (running(call)) result = `${opts.elapsed}s`;
    else if (call.status === "done") result = `${result} · ${opts.elapsed}s`;
  }
  // Tool names (an MCP tool's), errors and results come from outside: cleaned, and cut so the line
  // never wraps, however narrow the screen.
  const shortName = truncate(clean(s.name), Math.max(6, Math.floor(width / 3)), g.ellipsis);
  const name = shortName + " ".repeat(Math.max(0, 6 - textWidth(shortName)));
  const left = 2 + textWidth(name) + 1;
  result = truncate(clean(result), Math.max(4, width - left - 2 - 4), g.ellipsis);
  const room = Math.max(4, width - left - textWidth(result) - 2);
  const tgt = truncate(clean(s.target), room, g.ellipsis);
  const pad = Math.max(2, width - left - textWidth(tgt) - textWidth(result));
  const head: Line = [
    icon(call, s, g, opts.frame ?? 0),
    seg(" "),
    seg(name, { role: "tool", bold: true, ...(opts.focused ? { inverse: true } : {}) }),
    seg(" "),
    seg(tgt),
    seg(" ".repeat(pad)),
    seg(result, s.tone ? TONE[s.tone] : { dim: true }),
  ];
  if (!expanded || !canExpand(call)) return [head];
  const a = call.args ?? {};
  const indent = (lines: Line[]) => lines.map((l) => [seg("    "), ...l]);
  const lang = langForPath(str(a.path));
  const diffOpts = { width: width - 4, ...(opts.diffStyle ? { style: opts.diffStyle } : {}), ...(lang ? { lang } : {}), ...(opts.pending ? { pending: opts.pending } : {}) };
  if (call.name === "edit" && typeof a.old_string === "string" && typeof a.new_string === "string") {
    const { diff } = makeDiff(str(a.path), a.old_string, a.new_string);
    return [head, ...indent(diffLines(diff, 200, g, diffOpts))];
  }
  if (call.name === "write" && typeof a.content === "string") {
    return [head, ...indent(addedLines(a.content, 200, g, diffOpts))];
  }
  if (call.name === "shell" && call.result) {
    const body = call.result.split("\n").slice(1, 21).map((l) => [seg(clean(l), { dim: true })]);
    return [head, ...indent(body)];
  }
  return [head];
}

export function ToolLine({ call, expanded, width, ...opts }: { call: ToolCall; expanded?: boolean; width?: number } & ToolLineOpts) {
  return <StyledLines lines={toolLines(call, expanded, width, useGlyphs(), opts)} />;
}
