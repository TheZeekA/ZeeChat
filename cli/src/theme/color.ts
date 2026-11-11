// Colour values, the terminal's colour depth, and the mapping of a theme colour to that depth.
//
// The mapping is done here, not left to chalk: chalk's own detection says "16 million colours" for
// every Windows 10+ console, so on a 16-colour console a hex colour would come out as whatever the
// console makes of it. Here, depth 16 always gives one of the 16 ANSI names (which the console draws
// in its own palette, so a light conhost scheme is honoured), depth 256 an `ansi256(n)`, depth 16m
// the hex itself.

export type ColorDepth = 16 | 256 | "16m";

/**
 * The 16 ANSI colours as Windows draws them by default ("Campbell": conhost since Windows 10 1709
 * and Windows Terminal). Used to pick the nearest ANSI colour and to check contrast.
 */
export const ANSI16: Readonly<Record<string, string>> = {
  black: "#0C0C0C",
  red: "#C50F1F",
  green: "#13A10E",
  yellow: "#C19C00",
  blue: "#0037DA",
  magenta: "#881798",
  cyan: "#3A96DD",
  white: "#CCCCCC",
  brightBlack: "#767676",
  brightRed: "#E74856",
  brightGreen: "#16C60C",
  brightYellow: "#F9F1A5",
  brightBlue: "#3B78FF",
  brightMagenta: "#B4009E",
  brightCyan: "#61D6D6",
  brightWhite: "#F2F2F2",
};

/** Other names accepted for an ANSI colour. */
const ALIASES: Readonly<Record<string, string>> = { gray: "brightBlack", grey: "brightBlack" };

const HEX = /^#[0-9a-fA-F]{6}$/;

/** The canonical ANSI name for `name` (`gray` → `brightBlack`), or undefined if it isn't one. */
export function ansiName(name: string): string | undefined {
  if (Object.hasOwn(ANSI16, name)) return name;
  if (Object.hasOwn(ALIASES, name)) return ALIASES[name];
  return undefined;
}

export const isHex = (s: string) => HEX.test(s);

/** A theme colour value: `#rrggbb`, an ANSI name, or `"none"`. */
export const isColorValue = (s: unknown): s is string => typeof s === "string" && (s === "none" || isHex(s) || ansiName(s) !== undefined);

type Rgb = [number, number, number];

function rgb(color: string): Rgb {
  const hex = isHex(color) ? color : ANSI16[ansiName(color) ?? ""];
  if (!hex) throw new Error(`not a colour: ${color}`);
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const dist2 = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** The nearest of the 16 ANSI colours to `hex`, by distance in sRGB. */
export function nearestAnsi16(hex: string): string {
  const c = rgb(hex);
  let best = "black";
  let bestD = Infinity;
  for (const [name, h] of Object.entries(ANSI16)) {
    const d = dist2(c, rgb(h));
    if (d < bestD) {
      best = name;
      bestD = d;
    }
  }
  return best;
}

const CUBE = [0, 95, 135, 175, 215, 255];

/** The nearest xterm-256 colour (the 6×6×6 cube and the gray ramp; 0–15 vary by terminal). */
export function nearestAnsi256(hex: string): number {
  const c = rgb(hex);
  const near = (v: number) => CUBE.reduce((bi, x, i) => (Math.abs(x - v) < Math.abs(CUBE[bi] - v) ? i : bi), 0);
  const [r, g, b] = c.map(near);
  const cube: Rgb = [CUBE[r], CUBE[g], CUBE[b]];
  const avg = Math.round((c[0] + c[1] + c[2]) / 3);
  const gi = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const gv = 8 + gi * 10;
  return dist2(c, [gv, gv, gv]) < dist2(c, cube) ? 232 + gi : 16 + 36 * r + 6 * g + b;
}

/**
 * A theme colour at the terminal's depth: an ANSI name stays a name (the terminal's palette); a hex
 * colour is the nearest ANSI name at depth 16, `ansi256(n)` at 256, itself at 16m.
 */
export function toDepth(color: string, depth: ColorDepth): string {
  const name = ansiName(color);
  if (name) return name;
  if (!isHex(color)) return color;
  if (depth === 16) return nearestAnsi16(color);
  if (depth === 256) return `ansi256(${nearestAnsi256(color)})`;
  return color;
}

/** A colour from `toDepth` as Ink (chalk) spells it: `brightRed` → `redBright`, `brightBlack` → `gray`. */
export function inkColor(color: string): string {
  const name = ansiName(color);
  if (!name) return color;
  if (name === "brightBlack") return "gray";
  const m = /^bright([A-Z])(\w*)$/.exec(name);
  return m ? `${m[1].toLowerCase()}${m[2]}Bright` : name;
}

function luminance(color: string): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb(color).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio (1–21) of two colours (hex or ANSI names, drawn as `ANSI16`). */
export function contrast(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Whether a background colour is light (for an OSC 11 reply). */
export const isLight = (color: string) => luminance(color) > 0.18;

/** Running in a Windows console window (conhost), not Windows Terminal or another emulator. */
export function isConhost(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  return platform === "win32" && !env.WT_SESSION && !env.TERM_PROGRAM && !env.ConEmuANSI;
}

/**
 * `COLORTERM=truecolor|24bit` or Windows Terminal → 16m; conhost → 16; anything else → 256.
 *
 * Every conhost is treated as 16 colours on purpose, even Windows 10 1703+ which can draw 24-bit:
 * conhost's colour schemes (including light ones set in its Properties dialog) only remap the 16
 * ANSI colours, so sending ANSI names keeps the user's scheme in charge, and the 16-colour contrast
 * check of the built-in themes is what applies there. Windows Terminal (WT_SESSION) gets full colour.
 */
export function detectColorDepth(env: NodeJS.ProcessEnv, conhost: boolean): ColorDepth {
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit" || env.WT_SESSION) return "16m";
  if (conhost) return 16;
  return 256;
}
