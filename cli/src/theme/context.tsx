// The theme in effect for the screen: <ThemeProvider> at the top, useTheme() / useGlyphs() below.
// Without a provider (tests, or before settings are read) it is scarlet in full colour on a dark
// background with the fancy glyphs: round 1's look.

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { autoTheme, DEFAULT_THEME } from "./builtin";
import { inkColor, toDepth, type ColorDepth } from "./color";
import { glyphs, type Glyphs } from "./glyphs";
import { roleColor, type Background, type Role, type Theme } from "./roles";

/** A role's colour as Ink takes it, or undefined for the terminal's own. `marker`: for a status marker. */
export type ThemeColors = (role: Role, opts?: { marker?: boolean }) => string | undefined;

interface ThemeState {
  colors: ThemeColors;
  glyphs: Glyphs;
}

/** The status roles: plain text (only their markers coloured) while the background is a guess. */
export const STATUS_ROLES: readonly Role[] = ["warning", "error", "success"];

/**
 * A theme's resolver for one depth and background (cached per role). `plainStatus` (controller
 * ruling R13): the background was assumed, not detected, and the theme wasn't chosen explicitly,
 * so a status role's colour may be unreadable (yellow on a white conhost): its text is drawn in
 * the terminal's own colour and only its leading marker (`opts.marker`) keeps the colour.
 * Background roles have no colour in 16 colours (see BACKGROUND_ROLES).
 */
export function themeColors(theme: Theme, depth: ColorDepth, background: Background, plainStatus = false): ThemeColors {
  const cache = new Map<Role, string | undefined>();
  const color = (role: Role) => {
    if (cache.has(role)) return cache.get(role);
    const c = roleColor(theme, role, background);
    const out = c === undefined ? undefined : inkColor(toDepth(c, depth));
    cache.set(role, out);
    return out;
  };
  return (role, opts) => {
    if (depth === 16 && BACKGROUND_ROLES.includes(role)) return undefined;
    return plainStatus && !opts?.marker && STATUS_ROLES.includes(role) ? undefined : color(role);
  };
}

/**
 * Background roles. In 16 colours they're left to the terminal: a dark tint maps to plain green or
 * red (or black, or white) and would hide its own text (green on green) or fight the console's
 * background, so diffs fall back to coloured text alone there.
 */
export const BACKGROUND_ROLES: readonly Role[] = ["diff_add_bg", "diff_remove_bg"];

const DEFAULT: ThemeState = { colors: themeColors(DEFAULT_THEME, "16m", "dark"), glyphs: glyphs(false) };

const ThemeContext = createContext<ThemeState>(DEFAULT);

export function ThemeProvider({
  theme,
  depth,
  background,
  ascii = false,
  plainStatus = false,
  children,
}: {
  theme: Theme;
  depth: ColorDepth;
  background: Background;
  ascii?: boolean;
  /** See `themeColors`. */
  plainStatus?: boolean;
  children?: ReactNode;
}) {
  const value = useMemo(
    () => ({ colors: themeColors(theme, depth, background, plainStatus), glyphs: glyphs(ascii) }),
    [theme, depth, background, ascii, plainStatus],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = (): ThemeColors => useContext(ThemeContext).colors;
export const useGlyphs = (): Glyphs => useContext(ThemeContext).glyphs;

/**
 * The theme for a `theme` setting: `"auto"` (scarlet on dark, paper on light), or a theme by name
 * (any case); an unknown name is scarlet plus a warning.
 */
export function pickTheme(name: string | undefined, themes: readonly Theme[], background: Background): { theme: Theme; warning?: string } {
  const want = (name ?? "").trim();
  if (want === "" || want.toLowerCase() === "auto") return { theme: autoTheme(background) };
  const hit = themes.find((t) => t.name.toLowerCase() === want.toLowerCase());
  if (hit) return { theme: hit };
  return { theme: DEFAULT_THEME, warning: `No theme named "${want}"; using scarlet. Themes: ${themes.map((t) => t.name).join(", ")}.` };
}

/** The tip shown (once) when the console's background could only be assumed dark. */
export const LIGHT_CONSOLE_TIP = 'Light console? Set "theme": "paper" (or run /theme).';

/**
 * Whether a `theme` setting chose a theme on purpose: any settings file (or flag) naming one other
 * than "auto". The built-in default doesn't count.
 */
export const isExplicitTheme = (values: Array<string | undefined>): boolean =>
  values.some((v) => v !== undefined && v.trim() !== "" && v.trim().toLowerCase() !== "auto");

/**
 * How status text is drawn and whether to show the light-console tip: with the background assumed
 * (not detected) and no theme chosen on purpose, status roles are plain text with coloured markers;
 * the tip is shown in conhost, once (`tipShown` is whether it was shown before).
 */
export function statusLook(o: { detected: boolean; explicitTheme: boolean; conhost: boolean; tipShown: boolean }): { plainStatus: boolean; tip?: string } {
  const plainStatus = !o.detected && !o.explicitTheme;
  return { plainStatus, ...(plainStatus && o.conhost && !o.tipShown ? { tip: LIGHT_CONSOLE_TIP } : {}) };
}
