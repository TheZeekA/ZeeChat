// How the full-screen UI is handed to Ink's render().

/**
 * `incrementalRendering` stays off: Ink 6.8's incremental writer moves the cursor up one row too
 * few before redrawing a frame that ends in a newline, so every changed frame of a screen-high UI
 * lands one row lower and scrolls the terminal (header gone, input and footer doubled). Seen in
 * both conhost and Windows Terminal; the standard writer redraws in place.
 */
export const RENDER_OPTIONS = { exitOnCtrlC: false, patchConsole: false, incrementalRendering: false } as const;
