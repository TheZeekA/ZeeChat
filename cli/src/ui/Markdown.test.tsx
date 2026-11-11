import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { StyledLines, clean, graphemes, plain, wrapLine, seg, textWidth } from "./lines";
import { DEFAULT_THEME } from "../theme/builtin";
import { themeColors } from "../theme/context";
import { GLYPHS } from "../theme/glyphs";
import { highlight } from "./highlight";
import { hyperlinksEnabled, markdownLines } from "./Markdown";
import { renderTable } from "./MarkdownTable";

describe("markdownLines", () => {
  it("renders bold, lists and fenced code", () => {
    const lines = markdownLines("Added **GET /health**.\n\n- one\n- `two`\n\n```ts\nconst a = 1;\n```\n", GLYPHS.fancy, { width: 30 });
    expect(lines.map(plain)).toEqual(["Added GET /health.", "", "• one", "• two", "", "  ┌ ts " + "─".repeat(23), "  │ const a = 1;", "  └" + "─".repeat(27)]);
    expect(lines[0].find((s) => s.text === "GET /health")?.bold).toBe(true);
    // Inline code in the code_string role, which scarlet (the default) draws cyan as round 1 did.
    expect(lines[3].find((s) => s.text === "two")?.role).toBe("code_string");
    expect(themeColors(DEFAULT_THEME, "16m", "dark")("code_string")).toBe("cyan");
  });

  it("markdown headings, quotes, task lists, links", () => {
    const md = [
      "# Title",
      "## Part",
      "### Small",
      "Some *italic* and _also_ and **bold _both_** text.",
      "> quoted **words**",
      "- [ ] todo",
      "- [x] done",
      "See [the docs](https://example.com/docs) or <https://zee.chat>.",
    ].join("\n");
    const lines = markdownLines(md, GLYPHS.fancy, { width: 80, hyperlinks: false });
    expect(lines.map(plain)).toEqual([
      "Title",
      "Part",
      "Small",
      "Some italic and also and bold both text.",
      "│ quoted words",
      "☐ todo",
      "☑ done",
      // Without hyperlinks the target is shown after the text.
      "See the docs (https://example.com/docs) or https://zee.chat.",
    ]);
    const find = (row: number, text: string) => lines[row].find((s) => s.text === text);
    expect(find(0, "Title")).toMatchObject({ role: "accent", bold: true });
    expect(find(1, "Part")).toMatchObject({ bold: true });
    expect(find(1, "Part")?.role).toBeUndefined();
    expect(find(3, "italic")?.italic).toBe(true);
    expect(find(3, "also")?.italic).toBe(true);
    expect(find(3, "both")).toMatchObject({ bold: true, italic: true });
    expect(lines[4][0]).toMatchObject({ role: "muted", dim: true });
    expect(find(4, "words")).toMatchObject({ bold: true, italic: true });
    expect(find(7, "the docs")).toMatchObject({ underline: true });
    expect(find(7, "the docs")?.link).toBeUndefined();
    expect(find(7, " (https://example.com/docs)")?.dim).toBe(true);

    const ascii = markdownLines("> q\n- [ ] a\n- [x] b", GLYPHS.ascii, { width: 80 });
    expect(ascii.map(plain)).toEqual(["| q", "[ ] a", "[x] b"]);
  });

  it("OSC 8 only in Windows Terminal", () => {
    expect(hyperlinksEnabled({ WT_SESSION: "abc" })).toBe(true);
    expect(hyperlinksEnabled({})).toBe(false);
    const md = "See [docs](https://example.com/a?b=1).";
    const on = markdownLines(md, GLYPHS.fancy, { width: 80, hyperlinks: true });
    expect(on[0].find((s) => s.text === "docs")?.link).toBe("https://example.com/a?b=1");
    const frameOn = render(<StyledLines lines={on} />).lastFrame() ?? "";
    expect(frameOn).toContain("\x1b]8;;https://example.com/a?b=1\x1b\\");
    expect(frameOn).toContain("docs\x1b]8;;\x1b\\");
    const off = markdownLines(md, GLYPHS.fancy, { width: 80, hyperlinks: false });
    expect(render(<StyledLines lines={off} />).lastFrame() ?? "").not.toContain("\x1b]8");

    // A crafted URL can't smuggle terminal sequences: ESC and BEL are gone (or the link refused).
    for (const url of ["https://x.test/\x1b]8;;evil\x07", "https://x.test/\x07\x1b[2J", "javascript:alert(1)", "https://a b"]) {
      const lines = markdownLines(`[x](${url})`, GLYPHS.fancy, { width: 80, hyperlinks: true });
      const link = lines.flat().find((s) => s.link)?.link;
      if (link !== undefined) expect(link).not.toMatch(/[\x00-\x1f\x7f-\x9f\s]/);
      const frame = render(<StyledLines lines={lines} />).lastFrame() ?? "";
      expect(frame).not.toContain("\x07");
      expect(frame).not.toContain("\x1b[2J");
      expect(frame).not.toContain("evil\x07");
    }
    expect(markdownLines("[x](javascript:alert(1))", GLYPHS.fancy, { width: 80, hyperlinks: true }).flat().some((s) => s.link)).toBe(false);
  });

  it("ANSI escapes in code blocks are stripped", async () => {
    const md = "```ts\nconst a = '\x1b[31mred\x1b[0m';\x07\n\x1b]8;;http://evil\x1b\\x\n```";
    const before = markdownLines(md, GLYPHS.fancy, { width: 60 });
    await highlight("const a = '[31mred[0m';\n]8;;http://evil\\x", "ts");
    const after = markdownLines(md, GLYPHS.fancy, { width: 60 });
    for (const lines of [before, after]) {
      for (const s of lines.flat()) expect(s.text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      expect(lines.map(plain)).toContain("  │ const a = '[31mred[0m';");
    }
    // Once highlighted the block swaps to coloured tokens.
    expect(after.flat().find((s) => s.text === "const")?.role).toBe("code_keyword");
    const frame = render(<StyledLines lines={after} />).lastFrame() ?? "";
    expect(frame).not.toContain("\x1b]8;;http://evil");
  });

  it("code blocks wrap inside the box", () => {
    const lines = markdownLines("```\n" + "x".repeat(50) + "\n```", GLYPHS.ascii, { width: 30 });
    expect(lines.map(plain)).toEqual([
      "  +" + "-".repeat(27),
      "  | " + "x".repeat(26),
      "  | " + "x".repeat(24),
      "  +" + "-".repeat(27),
    ]);
    for (const l of lines) expect(textWidth(plain(l))).toBeLessThanOrEqual(30);
  });
});

/** Display columns at which `bar` appears in a line. */
function barColumns(line: string, bar: string): number[] {
  const out: number[] = [];
  let col = 0;
  for (const ch of graphemes(line)) {
    if (ch === bar) out.push(col);
    col += textWidth(ch);
  }
  return out;
}

describe("tables", () => {
  const rows = [
    ["Name", "Size", "Path"],
    ["日本語のファイル名", "12", "src/components/very/long/path/to/some/deeply/nested/file.tsx"],
    ["emoji 🎉🚀", "1234567", "C:\\Users\\someone\\Documents\\Projects\\ZeeChat\\cli\\src\\ui\\Markdown.tsx"],
    ["plain", "3", "a.ts"],
  ];
  const align = ["left", "right", "center"] as const;

  it("tables align with wide characters and never overflow", () => {
    for (const width of [40, 80, 120]) {
      const lines = renderTable(rows, [...align], width);
      const text = lines.map(plain);
      for (const l of text) expect(textWidth(l), `${width}: ${l}`).toBeLessThanOrEqual(width);
      const bars = text.filter((l) => l.includes("│")).map((l) => barColumns(l, "│"));
      expect(bars.length).toBeGreaterThan(rows.length - 1);
      for (const b of bars) expect(b, String(width)).toEqual(bars[0]);
      const cross = text.find((l) => l.includes("┼"))!;
      expect(barColumns(cross, "┼")).toEqual(bars[0]);
      // Every cell's text is still there, wrapped within its column if need be.
      const cols = rows[0].map((_, k) => text.filter((l) => !l.includes("┼")).map((l) => l.split("│")[k]).join("").replace(/\s/g, ""));
      expect(cols).toEqual(rows[0].map((_, k) => rows.map((r) => r[k]).join("").replace(/\s/g, "")));
    }
    // At 120 columns nothing needs to wrap: one row per table row plus the rule.
    expect(renderTable(rows, [...align], 140)).toHaveLength(rows.length + 1);
  });

  it("emoji sequences count as one two-column character and are never split", () => {
    const family = "👨‍👩‍👧‍👦";
    const flag = "🇳🇿";
    expect(textWidth(family)).toBe(2);
    expect(textWidth(flag)).toBe(2);
    expect(textWidth("é")).toBe(1); // e + combining acute
    const rows = [
      ["who", "flag"],
      [`${family}${family}${family} family`, flag],
      ["plain", "x"],
    ];
    for (const width of [9, 12, 40]) {
      const text = renderTable(rows, ["left", "center"], width).map(plain);
      for (const l of text) expect(textWidth(l), `${width}: ${l}`).toBeLessThanOrEqual(width);
      const bars = text.filter((l) => l.includes("│")).map((l) => barColumns(l, "│"));
      for (const b of bars) expect(b, String(width)).toEqual(bars[0]);
      // Each family stays whole.
      const all = text.join("\n");
      expect(all.split(family).length - 1, String(width)).toBe(3);
      expect(all).toContain(flag);
    }
    expect(renderTable(rows, ["left", "center"], 40).map(plain)[2]).toBe(`${family}${family}${family} family │  ${flag} `);
  });

  it("ragged rows: missing cells are empty, extra cells add columns", () => {
    const text = renderTable([["a", "b"], ["1"], ["x", "y", "zz"]], ["left", "right"], 40).map(plain);
    expect(text).toEqual(["a │ b │   ", "──┼───┼───", "1 │   │   ", "x │ y │ zz"]);
    const md = markdownLines("| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |", GLYPHS.fancy, { width: 40 }).map(plain);
    expect(md).toEqual(["a │ b │ c │  ", "──┼───┼───┼──", "1 │   │   │  ", "1 │ 2 │ 3 │ 4"]);
  });

  it("aligns cells left, right and centre", () => {
    const text = renderTable([["a", "b", "c"], ["xxxx", "1", "y"]], ["left", "right", "center"], 80).map(plain);
    expect(text).toEqual(["a    │ b │ c", "─────┼───┼──", "xxxx │ 1 │ y"]);
    const wide = renderTable([["head", "h"], ["x", "1"]], ["center", "right"], 80).map(plain);
    expect(wide[2]).toBe(" x   │ 1");
  });

  it("uses ASCII borders in the ASCII glyph set", () => {
    const text = renderTable([["a", "b"], ["c", "d"]], ["left", "left"], 80, GLYPHS.ascii).map(plain);
    expect(text).toEqual(["a | b", "--+--", "c | d"]);
  });

  it("GFM pipe tables in Markdown", () => {
    const md = "Intro\n\n| Name | 値 |\n|:-----|---:|\n| **a** | `1` |\n| b | 22 |\n\nAfter";
    const lines = markdownLines(md, GLYPHS.fancy, { width: 40 });
    expect(lines.map(plain)).toEqual(["Intro", "", "Name │ 値", "─────┼───", "a    │  1", "b    │ 22", "", "After"]);
    expect(lines[2].find((s) => s.text.includes("Name"))?.bold).toBe(true);
    const narrow = markdownLines("| a | b |\n|---|---|\n| " + "word ".repeat(20) + "| 日本語日本語日本語 |", GLYPHS.fancy, { width: 20 });
    for (const l of narrow) expect(textWidth(plain(l))).toBeLessThanOrEqual(20);
  });
});

describe("clean", () => {
  it("drops C0 and C1 control characters", () => {
    expect(clean("a\x1b[31mb\u009b31mc\u0085d\te")).toBe("a[31mb31mcd  e");
  });
});

describe("wrapLine", () => {
  it("breaks at spaces and keeps styles", () => {
    const rows = wrapLine([seg("hello "), seg("big world", { bold: true })], 8);
    expect(rows.map(plain)).toEqual(["hello", "big", "world"]);
    expect(rows[2][0].bold).toBe(true);
  });

  it("breaks a long word", () => {
    expect(wrapLine([seg("abcdefghij")], 4).map(plain)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("counts wide characters as two columns", () => {
    expect(wrapLine([seg("日本語です")], 4).map(plain)).toEqual(["日本", "語で", "す"]);
  });
});
