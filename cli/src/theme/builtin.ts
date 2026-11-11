// The built-in themes. Every text role is readable (WCAG contrast ≥ 4.5) on a Campbell black (#0C0C0C) and bright
// white (#F2F2F2) console, both in full colour and after mapping to the 16 ANSI colours (theme.test.ts checks it):
// a `{dark, light}` pair is used wherever one colour can't serve both backgrounds. Hex colours meant
// for light backgrounds are dark enough to map to black, red or blue (never green, yellow or cyan,
// which are unreadable on white in a 16-colour console).

import type { Role, RoleValue, Theme } from "./roles";

const v = (dark: string, light: string) => ({ dark, light });

const theme = (name: string, roles: Record<Role, RoleValue>): Theme => ({ name, roles });

/** The default: the brand scarlet on the terminal's own foreground and background (round 1's look). */
const scarlet = theme("scarlet", {
  accent: "#FF1744",
  text: "none",
  muted: "none",
  border: "none",
  user: "none",
  assistant: "none",
  thinking: "none",
  tool: "none",
  success: v("green", "#0A4D14"),
  warning: v("yellow", "#7A4A00"),
  error: v("brightRed", "red"),
  diff_add: "green",
  diff_remove: "red",
  diff_add_bg: v("#0F2E14", "#DDF4E0"),
  diff_remove_bg: v("#3A1014", "#FBE0E2"),
  code_keyword: v("#FF5C7A", "#B0002A"),
  code_string: v("cyan", "blue"),
  code_comment: v("cyan", "blue"),
  code_number: v("#FFB86C", "#8A3B00"),
  code_function: v("#7AB8FF", "#0B4FB3"),
  selection: "none",
  agent_build: v("#7AB8FF", "#0B4FB3"),
  agent_plan: v("#FFB86C", "#8A3B00"),
});

/** Warm oranges and ambers. */
const ember = theme("ember", {
  accent: v("#FF8A3D", "#B34700"),
  text: v("#F2E6DA", "#2B1A0E"),
  muted: v("#B8A898", "#3D3229"),
  border: v("#6B4A33", "#C9A88A"),
  user: v("#FFD8B0", "#5A2A00"),
  assistant: v("#F2E6DA", "#2B1A0E"),
  thinking: v("#B8A898", "#3D3229"),
  tool: v("#FFB86C", "#8A3B00"),
  success: v("#7BE07B", "#0A4D14"),
  warning: v("#FFD166", "#7A4A00"),
  error: v("#FF6B5C", "#A3141F"),
  diff_add: v("#7BE07B", "#0A4D14"),
  diff_remove: v("#FF6B5C", "#A3141F"),
  diff_add_bg: v("#1F2E14", "#E6F2DA"),
  diff_remove_bg: v("#3D1A12", "#FBE3DC"),
  code_keyword: v("#FF8A3D", "#B34700"),
  code_string: v("#FFD166", "#7A4A00"),
  code_comment: v("#B8A898", "#3D3229"),
  code_number: v("#FFB86C", "#8A3B00"),
  code_function: v("#FFD8B0", "#5A2A00"),
  selection: v("#4A2E1C", "#F5DCC6"),
  agent_build: v("#FF8A3D", "#B34700"),
  agent_plan: v("#FFD166", "#7A4A00"),
});

/** Deep blues and teals. */
const ocean = theme("ocean", {
  accent: v("#3DB8FF", "#0B5CAD"),
  text: v("#D6E4F0", "#0E1F33"),
  muted: v("#A8B8C8", "#2E3B4A"),
  border: v("#2E4A66", "#A8BFD6"),
  user: v("#9FD8FF", "#0B3D73"),
  assistant: v("#D6E4F0", "#0E1F33"),
  thinking: v("#A8B8C8", "#2E3B4A"),
  tool: v("#5FE0D0", "#0B4FB3"),
  success: v("#5FE08A", "#0A4D14"),
  warning: v("#FFD166", "#7A4A00"),
  error: v("#FF6B7A", "#A3141F"),
  diff_add: v("#5FE08A", "#0A4D14"),
  diff_remove: v("#FF6B7A", "#A3141F"),
  diff_add_bg: v("#0F2E24", "#DDF4EA"),
  diff_remove_bg: v("#3A1420", "#FBE0E6"),
  code_keyword: v("#3DB8FF", "#0B5CAD"),
  code_string: v("#5FE0D0", "#0B4FB3"),
  code_comment: v("#A8B8C8", "#2E3B4A"),
  code_number: v("#FFB86C", "#8A3B00"),
  code_function: v("#9FD8FF", "#0B3D73"),
  selection: v("#16324D", "#D2E6F7"),
  agent_build: v("#3DB8FF", "#0B5CAD"),
  agent_plan: v("#C792EA", "#6A1B9A"),
});

/** Leafy greens and bark browns. */
const forest = theme("forest", {
  accent: v("#5FD068", "#1E6B2A"),
  text: v("#DDE8D5", "#14210F"),
  muted: v("#B0BFA6", "#34402C"),
  border: v("#3A5233", "#B5C9A8"),
  user: v("#B8E6A0", "#1E4A12"),
  assistant: v("#DDE8D5", "#14210F"),
  thinking: v("#B0BFA6", "#34402C"),
  tool: v("#D9C27A", "#5A4400"),
  success: v("#7BE07B", "#0A4D14"),
  warning: v("#FFD166", "#7A4A00"),
  error: v("#FF7A6B", "#A3141F"),
  diff_add: v("#7BE07B", "#0A4D14"),
  diff_remove: v("#FF7A6B", "#A3141F"),
  diff_add_bg: v("#16301A", "#DFF2DC"),
  diff_remove_bg: v("#3A1A14", "#F8E1DC"),
  code_keyword: v("#5FD068", "#1E6B2A"),
  code_string: v("#D9C27A", "#5A4400"),
  code_comment: v("#B0BFA6", "#34402C"),
  code_number: v("#FFB86C", "#8A3B00"),
  code_function: v("#B8E6A0", "#1E4A12"),
  selection: v("#24401F", "#D8EBCF"),
  agent_build: v("#5FD068", "#1E6B2A"),
  agent_plan: v("#D9C27A", "#5A4400"),
});

/** Greys with one cool accent: quiet. */
const graphite = theme("graphite", {
  accent: v("#8AB4F8", "#1A56C4"),
  text: v("#E0E0E0", "#1E1E1E"),
  muted: v("#ABABAB", "#3C3C3C"),
  border: v("#4A4A4A", "#BDBDBD"),
  user: v("#FFFFFF", "#000000"),
  assistant: v("#E0E0E0", "#1E1E1E"),
  thinking: v("#ABABAB", "#3C3C3C"),
  tool: v("#B0B0B0", "#3A3A3A"),
  success: v("#8FD19E", "#0A4D14"),
  warning: v("#E6C07B", "#7A4A00"),
  error: v("#F28B82", "#A3141F"),
  diff_add: v("#8FD19E", "#0A4D14"),
  diff_remove: v("#F28B82", "#A3141F"),
  diff_add_bg: v("#1E2B22", "#E3F0E6"),
  diff_remove_bg: v("#2F1F1E", "#F6E3E1"),
  code_keyword: v("#8AB4F8", "#1A56C4"),
  code_string: v("#B0B0B0", "#3A3A3A"),
  code_comment: v("#ABABAB", "#3C3C3C"),
  code_number: v("#E6C07B", "#7A4A00"),
  code_function: v("#FFFFFF", "#000000"),
  selection: v("#3A3A3A", "#DADADA"),
  agent_build: v("#8AB4F8", "#1A56C4"),
  agent_plan: v("#E6C07B", "#7A4A00"),
});

/** For light terminals: ink on paper (with readable fallbacks should the background be dark). */
const paper = theme("paper", {
  accent: v("#FF5C7A", "#C8102E"),
  text: v("#E8E8E8", "#1A1A1A"),
  muted: v("#ABABAB", "#3C3C3C"),
  border: v("#4A4A4A", "#C4C4C4"),
  user: v("#FFFFFF", "#0D2B5C"),
  assistant: v("#E8E8E8", "#1A1A1A"),
  thinking: v("#ABABAB", "#3C3C3C"),
  tool: v("#7AB8FF", "#0B4FB3"),
  success: v("#7BE07B", "#0A4D14"),
  warning: v("#FFD166", "#7A4A00"),
  error: v("#FF6B7A", "#A3141F"),
  diff_add: v("#7BE07B", "#0A4D14"),
  diff_remove: v("#FF6B7A", "#A3141F"),
  diff_add_bg: v("#16301A", "#E2F5E4"),
  diff_remove_bg: v("#3A1420", "#FCE4E6"),
  code_keyword: v("#FF5C7A", "#A3141F"),
  code_string: v("#7BE07B", "#0A4D14"),
  code_comment: v("#ABABAB", "#3C3C3C"),
  code_number: v("#FFB86C", "#8A3B00"),
  code_function: v("#7AB8FF", "#0B4FB3"),
  selection: v("#3A3A3A", "#DCE6F5"),
  agent_build: v("#7AB8FF", "#0B4FB3"),
  agent_plan: v("#C792EA", "#6A1B9A"),
});

/** Maximum contrast: pure white or black text, saturated signal colours. */
const highContrast = theme("high-contrast", {
  accent: v("#FFFF00", "#0000C0"),
  text: v("#FFFFFF", "#000000"),
  muted: v("#C0C0C0", "#3A3A3A"),
  border: v("#FFFFFF", "#000000"),
  user: v("#00FFFF", "#00008B"),
  assistant: v("#FFFFFF", "#000000"),
  thinking: v("#C0C0C0", "#3A3A3A"),
  tool: v("#FFFF00", "#0000C0"),
  success: v("#00FF00", "#004000"),
  warning: v("#FFFF00", "#5A0060"),
  error: v("#FF6060", "#B00000"),
  diff_add: v("#00FF00", "#004000"),
  diff_remove: v("#FF6060", "#B00000"),
  diff_add_bg: v("#003300", "#CCFFCC"),
  diff_remove_bg: v("#400000", "#FFCCCC"),
  code_keyword: v("#FFFF00", "#0000C0"),
  code_string: v("#00FF00", "#004000"),
  code_comment: v("#C0C0C0", "#3A3A3A"),
  code_number: v("#00FFFF", "#00008B"),
  code_function: v("#FFFFFF", "#000000"),
  selection: v("#0000C0", "#FFFF00"),
  agent_build: v("#00FFFF", "#00008B"),
  agent_plan: v("#FFFF00", "#5A0060"),
});

/** Only the terminal's 16 ANSI colours, so the terminal's own colour scheme decides the look. */
const terminal = theme("terminal", {
  accent: v("brightRed", "red"),
  text: "none",
  // brightBlack (#767676) is under 4.5:1 on both Campbell black and white: the terminal's own colour, dimmed.
  muted: "none",
  border: "brightBlack",
  user: v("brightCyan", "blue"),
  assistant: "none",
  thinking: "none",
  tool: v("brightBlue", "blue"),
  success: v("brightGreen", "black"),
  warning: v("brightYellow", "magenta"),
  error: v("brightRed", "red"),
  diff_add: v("green", "blue"),
  diff_remove: v("brightRed", "red"),
  diff_add_bg: "none",
  diff_remove_bg: "none",
  code_keyword: v("brightMagenta", "magenta"),
  code_string: v("green", "blue"),
  code_comment: "brightBlack",
  code_number: v("yellow", "red"),
  code_function: v("brightBlue", "blue"),
  selection: "none",
  agent_build: v("brightBlue", "blue"),
  agent_plan: v("brightYellow", "magenta"),
});

export const BUILTIN_THEMES: readonly Theme[] = [scarlet, ember, ocean, forest, graphite, paper, highContrast, terminal];

export const DEFAULT_THEME = scarlet;

/** `"auto"` (or no theme): scarlet on a dark background, paper on a light one. */
export const autoTheme = (background: "dark" | "light"): Theme => (background === "light" ? paper : scarlet);
