// The top line: `◆ ZeeChat   <folder>  ·  <branch> ✓|●          [auto] <agent> · <model>` (no ✓|●
// in a folder that isn't trusted; `auto` while auto-approve is on). Always one row:
// the folder is cut in the middle first, then the branch, then the model, so nothing wraps.

import type { Role } from "../theme/roles";
import type { GitInfo } from "./gitStatus";
import { StyledLine, charWidth, clean, seg, textWidth, truncate, type Line } from "./lines";
import { useGlyphs, type Glyphs } from "./theme";

export interface HeaderProps {
  width: number;
  folder: string;
  model: string;
  agent: string;
  /** Undefined: not a git repository (or git missing): no git segment. */
  git?: GitInfo;
  /** Auto-approve is on: `auto` before the agent, in the warning colour. */
  auto?: boolean;
  /** The settings file could not be read, so this model is a default, not the one the user configured. */
  fallback?: boolean;
}

export const FALLBACK_NOTE = " (fallback: settings error)";

const AUTO_MARK = "auto";

/** `s` cut to `width` columns by dropping its middle (`G:\pro…\shop-api`). */
export function middleTruncate(s: string, width: number, ellipsis = "…"): string {
  if (textWidth(s) <= width) return s;
  const room = width - textWidth(ellipsis);
  if (room <= 0) return truncate(s, width, ellipsis);
  const chars = [...s];
  let head = "";
  let tail = "";
  let hw = 0;
  let tw = 0;
  let i = 0;
  let j = chars.length - 1;
  // Alternate ends, keeping the tail (the folder's own name) a little longer.
  while (i <= j) {
    const takeTail = tw <= hw;
    const ch = takeTail ? chars[j] : chars[i];
    const w = charWidth(ch.codePointAt(0)!);
    if (hw + tw + w > room) break;
    if (takeTail) {
      tail = ch + tail;
      tw += w;
      j--;
    } else {
      head += ch;
      hw += w;
      i++;
    }
  }
  return head + ellipsis + tail;
}

const BRANCH_MAX = 24;

/** The theme role an agent is drawn in: build and plan have their own, custom agents the accent. */
export function agentRole(agent: string): Role {
  return agent === "build" ? "agent_build" : agent === "plan" ? "agent_plan" : "accent";
}

export function headerLine({ width, folder, model: configured, agent, git, auto, fallback }: HeaderProps, g: Glyphs): Line {
  const model = fallback ? `${configured}${FALLBACK_NOTE}` : configured;
  const brand = `${g.brand} ZeeChat`;
  let right = `${clean(agent)} · ${clean(model)}`;
  // The auto-approve mark is never cut: it is reserved like the brand.
  const mark = auto ? `${AUTO_MARK} ` : "";
  const fixed = textWidth(brand) + 3 + 2 + mark.length; // brand, gap, at least two spaces before the right side, the mark
  const minFolder = 8;
  // The folder keeps at least a few columns; past that the branch gives way (to 10 columns), then
  // the model, then the git segment goes.
  const branchW = git ? Math.min(BRANCH_MAX, textWidth(clean(git.branch))) : 0;
  const over = fixed + minFolder + (git ? 7 + branchW : 0) + textWidth(right) - width;
  const branch = git ? truncate(clean(git.branch), Math.max(Math.min(10, branchW), branchW - Math.max(0, over)), g.ellipsis) : "";
  const gitW = git ? 5 + textWidth(branch) + (git.dirty !== undefined ? 2 : 0) : 0; // "  ·  " branch " ✓"
  let showGit = !!git;
  if (fixed + minFolder + gitW + textWidth(right) > width) {
    right = truncate(right, Math.max(8, width - fixed - minFolder - gitW), g.ellipsis);
  }
  if (fixed + minFolder + gitW + textWidth(right) > width) showGit = false;
  const folderRoom = Math.max(1, width - fixed - (showGit ? gitW : 0) - textWidth(right));
  const dir = middleTruncate(clean(folder), folderRoom, g.ellipsis);
  const line: Line = [seg(brand, { role: "accent", bold: true }), seg("   "), seg(dir, { role: "text" })];
  if (showGit && git) {
    line.push(seg("  ·  ", { dim: true }), seg(branch, { role: "text" }));
    // No mark when the state isn't known (safe settings were chosen, or git couldn't tell).
    if (git.dirty !== undefined) line.push(seg(" "), git.dirty ? seg(g.bullet, { role: "warning", marker: true }) : seg(g.ok, { role: "success", marker: true }));
  }
  const used = line.reduce((n, s) => n + textWidth(s.text), 0);
  const pad = width - used - mark.length - textWidth(right);
  if (pad < 1) {
    // Too narrow for both sides: the left part alone, cut to the width, but the auto-approve mark
    // is still reserved at the end (it must never disappear).
    const tail = auto ? ` ${AUTO_MARK}` : "";
    const room = Math.max(0, width - tail.length);
    const text = truncate(line.map((s) => s.text).join(""), room, g.ellipsis);
    const out: Line = [seg(text.slice(0, brand.length), { role: "accent", bold: true }), seg(text.slice(brand.length))];
    if (auto) out.push(seg(" "), seg(AUTO_MARK, { role: "warning", bold: true, marker: true }));
    return out;
  }
  line.push(seg(" ".repeat(pad)));
  if (auto) line.push(seg(AUTO_MARK, { role: "warning", bold: true, marker: true }), seg(" "));
  const full = `${clean(agent)} · ${clean(model)}`;
  if (right === full) line.push(seg(clean(agent), { role: agentRole(agent), bold: true }), seg(" · ", { dim: true }), seg(clean(model), { role: "text" }));
  else line.push(seg(right, { dim: true }));
  return line;
}

export function Header(props: HeaderProps) {
  return <StyledLine line={headerLine(props, useGlyphs())} />;
}
