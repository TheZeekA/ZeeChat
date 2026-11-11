// The welcome view that fills an empty transcript: the logo (block letters from 60 columns, else
// the plain name), the folder and model, one line per loaded extra, and six tips.

import { middleTruncate } from "./Header";
import { StyledLines, clean, seg, textWidth, truncate, type Line } from "./lines";
import { GLYPHS, useGlyphs, type Glyphs } from "./theme";

export interface WelcomeExtras {
  /** Project instruction files in effect (paths as shown). */
  instructions: string[];
  /** MCP servers that started. */
  mcp: string[];
  /** Providers added by the settings file. */
  providers: number;
}

export interface WelcomeProps {
  width: number;
  model: string;
  folder: string;
  extras: WelcomeExtras;
  /** The agent-cycle key as shown (default Shift+Tab). */
  agentKey?: string;
}

/** Block letters for Z E E C H A T, 5 rows of 6 columns each. */
const LETTERS: string[][] = [
  ["██████", "   ██ ", "  ██  ", " ██   ", "██████"],
  ["██████", "██    ", "█████ ", "██    ", "██████"],
  ["██████", "██    ", "█████ ", "██    ", "██████"],
  [" █████", "██    ", "██    ", "██    ", " █████"],
  ["██  ██", "██  ██", "██████", "██  ██", "██  ██"],
  [" ████ ", "██  ██", "██████", "██  ██", "██  ██"],
  ["██████", "  ██  ", "  ██  ", "  ██  ", "  ██  "],
];
/** "Zee" and "Chat": two tones of the one brand word. */
const ZEE = 3;
export const LOGO_MIN_WIDTH = 60;

function logo(g: Glyphs): Line[] {
  const block = g === GLYPHS.ascii ? "#" : "█";
  return LETTERS[0].map((_, row) => {
    const part = (from: number, to: number) => LETTERS.slice(from, to).map((l) => l[row]).join(" ").replace(/█/g, block);
    return [seg("  "), seg(part(0, ZEE), { role: "accent", bold: true }), seg(" "), seg(part(ZEE, LETTERS.length), { role: "text", bold: true })];
  });
}

const tips = (agentKey: string): Array<[key: string, what: string]> => [
  ["/", "commands"],
  ["@", "files"],
  [agentKey, "plan mode"],
  ["/theme", "looks"],
  ["/guide", "user guide"],
  ["Ctrl+C", "twice to quit"],
];

/** The tips, packed into as few rows as fit `width` (one per row when narrow). */
function tipLines(width: number, agentKey: string): Line[] {
  const sep = "  ·  ";
  const rows: Line[] = [];
  let row: Line = [];
  let used = 0;
  for (const [key, what] of tips(agentKey)) {
    const w = textWidth(`${key} ${what}`);
    if (row.length && 2 + used + sep.length + w > width) {
      rows.push(row);
      row = [];
      used = 0;
    }
    if (!row.length) row.push(seg("  "));
    else {
      row.push(seg(sep, { dim: true }));
      used += sep.length;
    }
    row.push(seg(key, { role: "text", bold: true }), seg(` ${what}`, { dim: true }));
    used += w;
  }
  if (row.length) rows.push(row);
  return rows;
}

export function welcomeLines({ width, model, folder, extras, agentKey = "Shift+Tab" }: WelcomeProps, g: Glyphs): Line[] {
  const out: Line[] = [[]];
  if (width >= LOGO_MIN_WIDTH) out.push(...logo(g));
  else out.push([seg("  "), seg(`${g.brand} ZeeChat`, { role: "accent", bold: true })]);
  out.push([]);
  const facts: Array<[string, string]> = [
    ["Folder", clean(folder)],
    ["Model", clean(model)],
  ];
  if (extras.instructions.length) facts.push(["Instructions", extras.instructions.map(clean).join(", ")]);
  if (extras.mcp.length) facts.push(["MCP servers", extras.mcp.map(clean).join(", ")]);
  if (extras.providers > 0) facts.push(["Settings", `${extras.providers} ${extras.providers === 1 ? "provider" : "providers"} from settings`]);
  const labelW = Math.max(...facts.map(([l]) => l.length));
  const room = Math.max(4, width - 2 - labelW - 2);
  for (const [label, value] of facts) {
    const shown = label === "Folder" ? middleTruncate(value, room, g.ellipsis) : truncate(value, room, g.ellipsis);
    out.push([seg(`  ${label.padEnd(labelW)}  `, { dim: true }), seg(shown, { role: "text" })]);
  }
  out.push([], ...tipLines(width, agentKey));
  return out;
}

export function Welcome(props: WelcomeProps) {
  return <StyledLines lines={welcomeLines(props, useGlyphs())} />;
}
