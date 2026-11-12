// Test helper: give node-environment tests the DOM parser that validateSvg needs at runtime (webview).
import { vi } from "vitest";
// @ts-ignore jsdom ships no types and is only a test dependency
import { JSDOM } from "jsdom";

export function stubDom(): void {
  const w = new JSDOM("").window;
  vi.stubGlobal("DOMParser", w.DOMParser);
  vi.stubGlobal("XMLSerializer", w.XMLSerializer);
}
