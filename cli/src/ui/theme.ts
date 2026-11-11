// Colours and glyphs for the UI now come from the theme layer (cli/src/theme): segments name a role
// (`seg(text, { role: "error" })`) and components read `useTheme()` / `useGlyphs()`. This module
// re-exports it for the UI files.
//
// Round 1's look is kept under the default theme (scarlet): the brand accent on the brand word, the
// prompt marker and the permission and trust borders; diff and status colours in the terminal's own
// named colours; dim for secondary text.

export { ThemeProvider, useGlyphs, useTheme, type ThemeColors } from "../theme/context";
export { GLYPHS, glyphs, type Glyphs } from "../theme/glyphs";
export type { Role } from "../theme/roles";
