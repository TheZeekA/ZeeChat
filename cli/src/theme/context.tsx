// The theme in effect for the screen: <ThemeProvider> at the top, useTheme() / useGlyphs() below.
// Without a provider (tests, or before settings are read) it is scarlet in full colour on a dark
// background with the fancy glyphs: round 1's look.

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { autoTheme, DEFAULT_THEME } from "./builtin";
import { inkColor, toDepth, type ColorDepth } from "./color";
import { glyphs, type Glyphs } from "./glyphs";
import { roleColor, type Background, type Role, type Theme } from "./roles";

/** A role's colour as Ink takes it, or undefined for the terminal's own. */
export type ThemeColors = (role: Role) => string | undefined;

interface ThemeState {
  colors: ThemeColors;
  glyphs: Glyphs;
}

/** A theme's resolver for one depth and background (cached per role). */
export function themeColors(theme: Theme, depth: ColorDepth, background: Background): ThemeColors {
  const cache = new Map<Role, string | undefined>();
  return (role) => {
    if (cache.has(role)) return cache.get(role);
    const c = roleColor(theme, role, background);
    const out = c === undefined ? undefined : inkColor(toDepth(c, depth));
    cache.set(role, out);
    return out;
  };
}

const DEFAULT: ThemeState = { colors: themeColors(DEFAULT_THEME, "16m", "dark"), glyphs: glyphs(false) };

const ThemeContext = createContext<ThemeState>(DEFAULT);

export function ThemeProvider({
  theme,
  depth,
  background,
  ascii = false,
  children,
}: {
  theme: Theme;
  depth: ColorDepth;
  background: Background;
  ascii?: boolean;
  children?: ReactNode;
}) {
  const value = useMemo(() => ({ colors: themeColors(theme, depth, background), glyphs: glyphs(ascii) }), [theme, depth, background, ascii]);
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
