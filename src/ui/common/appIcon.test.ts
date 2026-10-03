import { appIconSvg, normalizeHex } from "./appIcon";

test("tile variants draw a rounded square behind a scarlet mark", () => {
  expect(appIconSvg({ variant: "classic", color: "" })).toMatch(/<rect[^>]*fill="#141519"/);
  expect(appIconSvg({ variant: "light", color: "" })).toMatch(/<rect[^>]*fill="#FFFFFF"/);
  expect(appIconSvg({ variant: "light", color: "#00FF00" })).toContain('stroke="#FF1744"');
});

test("symbol has no background, a bolder stroke and the chosen colour", () => {
  const svg = appIconSvg({ variant: "symbol", color: "#2979ff" });
  expect(svg).not.toContain("<rect");
  expect(svg).toContain('stroke="#2979FF"');
  expect(svg).toContain('stroke-width="18"');
  // falls back to scarlet for junk input
  expect(appIconSvg({ variant: "symbol", color: "red" })).toContain('stroke="#FF1744"');
});

test("normalizeHex", () => {
  expect(normalizeHex("#abc")).toBe("#AABBCC");
  expect(normalizeHex("12ab3F")).toBe("#12AB3F");
  expect(normalizeHex("#12345")).toBeUndefined();
});
