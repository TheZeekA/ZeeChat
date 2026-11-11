import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME } from "../theme/builtin";
import { themeColors } from "../theme/context";
import { GLYPHS } from "../theme/glyphs";
import { Diff, addedLines, diffLines } from "./Diff";
import { plain, textWidth } from "./lines";
import { tick } from "./testkit";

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

describe("Diff code colours", () => {
  const TS = ["@@ -1,2 +1,2 @@", " keep();", '-const value = "a";', '+const value = "b";', ""].join("\n");
  const settle = async <T,>(make: (pending: { value: boolean }) => T): Promise<T> => {
    for (let i = 0; i < 100; i++) {
      const pending = { value: false };
      const out = make(pending);
      if (!pending.value) return out;
      await tick(20);
    }
    throw new Error("never settled");
  };

  it("a TypeScript diff colours a keyword with code_keyword and keeps the add/remove background", async () => {
    const lines = await settle((pending) => diffLines(TS, Infinity, GLYPHS.fancy, { lang: "ts", pending }));
    const add = lines.find((l) => plain(l).includes('+const value = "b"'))!;
    expect(add.find((s) => s.text.includes("const"))).toMatchObject({ role: "code_keyword", bg: "diff_add_bg" });
    expect(add.find((s) => s.text === "b")).toMatchObject({ role: "code_string", bg: "diff_add_bg" });
    const del = lines.find((l) => plain(l).includes('-const value = "a"'))!;
    expect(del.find((s) => s.text.includes("const"))).toMatchObject({ role: "code_keyword", bg: "diff_remove_bg" });
    // The sign keeps the diff colour; the text is as before.
    expect(del.find((s) => s.text === "-")).toMatchObject({ role: "diff_remove" });
    expect(lines.map(plain)).toEqual(diffLines(TS).map(plain));
  });

  it("the first draw is plain and says a better one is coming", async () => {
    const first = { value: false };
    diffLines(['@@ -1 +1 @@', "-let zz1 = 1;", "+let zz2 = 2;"].join("\n"), Infinity, GLYPHS.fancy, { lang: "ts", pending: first });
    expect(first.value).toBe(true);
    await tick(50);
  });

  it("changed words stay marked on top of the colours", async () => {
    const lines = await settle((pending) => diffLines(TS, Infinity, GLYPHS.fancy, { lang: "ts", pending }));
    const add = lines.find((l) => plain(l).includes('+const value = "b"'))!;
    expect(add.some((s) => s.inverse && s.text.includes("b"))).toBe(true);
    expect(add.find((s) => s.inverse && s.text.includes("b"))).toMatchObject({ role: "code_string", bg: "diff_add_bg" });
  });

  it("no grammar -> today's plain diff", () => {
    const pending = { value: false };
    const plainLines = diffLines(TS);
    for (const lang of [undefined, "brainfork"]) {
      expect(diffLines(TS, Infinity, GLYPHS.fancy, { ...(lang ? { lang } : {}), pending })).toEqual(plainLines);
    }
    expect(pending.value).toBe(false);
  });

  it("a new .py file's preview is highlighted", async () => {
    const lines = await settle((pending) => addedLines("def f():\n    return 'x'\n", Infinity, GLYPHS.fancy, { lang: "py", pending }));
    expect(lines.map(plain)).toEqual(["1 +def f():", "2 +    return 'x'"]);
    expect(lines[0].find((s) => s.text.includes("def"))).toMatchObject({ role: "code_keyword", bg: "diff_add_bg" });
    expect(lines[1].find((s) => s.text.includes("'x'"))).toMatchObject({ role: "code_string" });
  });

  it("a multi-line comment colours its inner lines (a hunk is highlighted as one block)", async () => {
    const diff = ["@@ -1,3 +1,3 @@", " /*", "-middle", "+centre", " */", ""].join("\n");
    const lines = await settle((pending) => diffLines(diff, Infinity, GLYPHS.fancy, { lang: "ts", pending }));
    expect(lines.find((l) => plain(l).includes("+centre"))!.find((s) => s.text.includes("centre"))?.role).toBe("code_comment");
  });

  it("wrapped and split views keep the colours and the width", async () => {
    const lines = await settle((pending) => diffLines(TS, Infinity, GLYPHS.fancy, { lang: "ts", pending, width: 150, style: "split" }));
    for (const l of lines) expect(textWidth(plain(l))).toBeLessThanOrEqual(150);
    expect(lines.flat().some((s) => s.role === "code_keyword" && s.bg === "diff_add_bg")).toBe(true);
    expect(lines.flat().some((s) => s.role === "code_keyword" && s.bg === "diff_remove_bg")).toBe(true);
  });
});
