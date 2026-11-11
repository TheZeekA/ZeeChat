// The named colour roles a theme sets, and what a role's value may be.

export const ROLES = [
  "accent",
  "text",
  "muted",
  "border",
  "user",
  "assistant",
  "thinking",
  "tool",
  "success",
  "warning",
  "error",
  "diff_add",
  "diff_remove",
  "diff_add_bg",
  "diff_remove_bg",
  "code_keyword",
  "code_string",
  "code_comment",
  "code_number",
  "code_function",
  "selection",
  "agent_build",
  "agent_plan",
] as const;

export type Role = (typeof ROLES)[number];

/** The roles people read as text: checked for contrast in 16 colours on black and white. */
export const TEXT_ROLES = ["text", "user", "assistant", "thinking", "tool", "success", "warning", "error", "muted"] as const satisfies readonly Role[];

/** `#rrggbb`, an ANSI colour name, or `"none"` (the terminal's own colour). */
export type ColorValue = string;
/** One colour, or one for dark and one for light backgrounds. */
export type RoleValue = ColorValue | { dark: ColorValue; light: ColorValue };

export interface Theme {
  name: string;
  roles: Record<Role, RoleValue>;
}

export type Background = "dark" | "light";

export const isRole = (s: string): s is Role => (ROLES as readonly string[]).includes(s);

/** A role's colour for the background: `"none"` or a missing value is undefined. */
export function roleColor(theme: Theme, role: Role, background: Background): ColorValue | undefined {
  const v = theme.roles[role];
  const c = typeof v === "string" ? v : v?.[background];
  return c === undefined || c === "none" ? undefined : c;
}
