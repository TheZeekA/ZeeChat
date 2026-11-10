// Helpers for the UI tests.

export const tick = (ms = 60) => new Promise<void>((r) => setTimeout(r, ms));
