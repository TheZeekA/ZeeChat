import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME } from "../theme/builtin";
import { themeColors } from "../theme/context";
import { GLYPHS } from "../theme/glyphs";
import { Diff, addedLines, diffLines } from "./Diff";
import { plain, textWidth } from "./lines";

const DIFF = [
  "===================================================================",
  "--- src/a.ts",
  "+++ src/a.ts",
  "@@ -1,3 +1,3 @@",
  " keep",
  "-gone",
  "+added",
  "",
].join("\n");

describe("Diff", () => {
  it("colours added lines green and removed lines red", () => {
    const lines = diffLines(DIFF);
    // The first segment after the (dim) line-number gutter.
    const find = (t: string) => lines.find((l) => plain(l).endsWith(t))?.filter((s) => !s.dim);
    // Segments name theme roles; scarlet (the default) draws them as round 1 did.
    const scarlet = themeColors(DEFAULT_THEME, "16m", "dark");
    expect(find("+added")?.[0].role).toBe("diff_add");
    expect(find("-gone")?.[0].role).toBe("diff_remove");
    expect(find(" keep")?.[0].role).toBeUndefined();
    expect(scarlet("diff_add")).toBe("green");
    expect(scarlet("diff_remove")).toBe("red");
    expect(scarlet(find("@@ -1,3 +1,3 @@")![0].role!)).toBe("cyan");
  });

  it("drops the file headers and renders the hunks", () => {
    const frame = render(<Diff diff={DIFF} />).lastFrame() ?? "";
    expect(frame).not.toContain("+++");
    expect(frame).not.toContain("=====");
    expect(frame).toContain("@@ -1,3 +1,3 @@");
    expect(frame).toContain("+added");
    expect(frame).toContain("-gone");
  });

  const CHANGE = ["@@ -9,3 +9,3 @@", " keep", "-const value = 1;", "+const value = 2;", " tail", ""].join("\n");

  it("diff has line numbers and word highlights", () => {
    const lines = diffLines(CHANGE);
    expect(lines.map(plain)).toEqual(["@@ -9,3 +9,3 @@", " 9  9  keep", "10    -const value = 1;", "   10 +const value = 2;", "11 11  tail"]);
    const gutter = lines[1][0];
    expect(gutter.dim).toBe(true);
    const removed = lines[2].filter((s) => !s.dim);
    const added = lines[3].filter((s) => !s.dim);
    for (const s of removed) expect(s).toMatchObject({ role: "diff_remove", bg: "diff_remove_bg" });
    for (const s of added) expect(s).toMatchObject({ role: "diff_add", bg: "diff_add_bg" });
    // Only the changed word stands out.
    expect(removed.filter((s) => s.inverse).map((s) => s.text)).toEqual(["1"]);
    expect(added.filter((s) => s.inverse).map((s) => s.text)).toEqual(["2"]);
    // Lines with nothing in common aren't word-highlighted.
    const apart = diffLines("@@ -1 +1 @@\n-alpha\n+omega\n");
    expect(apart.flat().some((s) => s.inverse)).toBe(false);
    // New files are numbered from 1.
    expect(addedLines("a\nb").map(plain)).toEqual(["1 +a", "2 +b"]);
  });

  it("added and removed lines fill the width with their background", () => {
    const lines = diffLines(CHANGE, Infinity, GLYPHS.fancy, { width: 40 });
    expect(textWidth(plain(lines[2]))).toBe(40);
    expect(lines[2][lines[2].length - 1]).toMatchObject({ bg: "diff_remove_bg" });
    expect(textWidth(plain(lines[1]))).toBeLessThanOrEqual(40);
    // A long line wraps under its own gutter.
    const long = diffLines(`@@ -1 +1 @@\n+${"word ".repeat(20)}\n`, Infinity, GLYPHS.fancy, { width: 40 });
    expect(long.length).toBeGreaterThan(3);
    for (const l of long) expect(textWidth(plain(l))).toBeLessThanOrEqual(40);
    expect(plain(long[1]).startsWith("1 +word")).toBe(true);
    expect(plain(long[2])).toMatch(/^ {3}word/);
  });

  it("backgrounds are dropped in 16 colours, where they can't be told apart from the text", () => {
    const full = themeColors(DEFAULT_THEME, "16m", "dark");
    const sixteen = themeColors(DEFAULT_THEME, 16, "light", true);
    expect(full("diff_add_bg")).toBeDefined();
    expect(sixteen("diff_add_bg")).toBeUndefined();
    expect(sixteen("diff_remove_bg")).toBeUndefined();
    expect(themeColors(DEFAULT_THEME, 16, "dark")("diff_remove_bg")).toBeUndefined();
    expect(sixteen("diff_add")).toBeDefined();
  });

  it("split diff at 140 columns", () => {
    const split = diffLines(CHANGE, Infinity, GLYPHS.fancy, { width: 140, style: "split" });
    const text = split.map(plain);
    const row = text.find((l) => l.includes("-const value = 1;"))!;
    expect(row).toContain("+const value = 2;");
    expect(row.indexOf("+const")).toBeGreaterThan(row.indexOf("-const"));
    expect(text.find((l) => l.includes("keep"))!.match(/keep/g)).toHaveLength(2);
    for (const l of text) expect(textWidth(l)).toBeLessThanOrEqual(140);
    // Narrower than 140, or unified asked for: one column.
    for (const opts of [{ width: 139, style: "split" as const }, { width: 200, style: "unified" as const }]) {
      const one = diffLines(CHANGE, Infinity, GLYPHS.fancy, opts).map(plain);
      expect(one.some((l) => l.includes("-const") && l.includes("+const"))).toBe(false);
    }
    const frame = render(<Diff diff={CHANGE} width={150} diffStyle="split" />).lastFrame() ?? "";
    expect(frame.split("\n").some((l) => l.includes("-const value = 1;") && l.includes("+const value = 2;"))).toBe(true);
  });
});
