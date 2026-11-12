import { describe, expect, it } from "vitest";
import { parseMarkdown, splitIndent } from "./markdown";

describe("parseMarkdown", () => {
  it("maps headings and paragraphs with inline styles", () => {
    const blocks = parseMarkdown(
      "# Title\n\nHello **bold** and *it* and [link](https://x.test) plus `code`.\n",
    );
    expect(blocks).toEqual([
      { kind: "heading", level: 1, inlines: [{ text: "Title" }] },
      {
        kind: "para",
        inlines: [
          { text: "Hello " },
          { text: "bold", bold: true },
          { text: " and " },
          { text: "it", italic: true },
          { text: " and " },
          { text: "link", link: "https://x.test" },
          { text: " plus " },
          { text: "code", code: true },
          { text: "." },
        ],
      },
    ]);
  });

  it("clamps deep headings to level 4", () => {
    expect(parseMarkdown("###### Deep")[0]).toMatchObject({ kind: "heading", level: 4 });
  });

  it("maps unordered and ordered lists", () => {
    expect(parseMarkdown("- a\n- b\n")).toEqual([
      { kind: "list", ordered: false, items: [[{ text: "a" }], [{ text: "b" }]] },
    ]);
    expect(parseMarkdown("1. one\n2. two\n")).toEqual([
      { kind: "list", ordered: true, items: [[{ text: "one" }], [{ text: "two" }]] },
    ]);
  });

  it("flattens nested lists with indentation", () => {
    const [list] = parseMarkdown("- a\n  - b\n    - c\n- d\n");
    if (list.kind !== "list") throw new Error("expected list");
    expect(list.items.map(splitIndent)).toEqual([
      { depth: 0, inlines: [{ text: "a" }] },
      { depth: 1, inlines: [{ text: "b" }] },
      { depth: 2, inlines: [{ text: "c" }] },
      { depth: 0, inlines: [{ text: "d" }] },
    ]);
  });

  it("maps a GFM table", () => {
    const md = "| A | B |\n|---|---|\n| 1 | **2** |\n| 3 | 4 |\n";
    expect(parseMarkdown(md)).toEqual([
      {
        kind: "table",
        header: [[{ text: "A" }], [{ text: "B" }]],
        rows: [
          [[{ text: "1" }], [{ text: "2", bold: true }]],
          [[{ text: "3" }], [{ text: "4" }]],
        ],
      },
    ]);
  });

  it("maps code, quote and rule", () => {
    expect(parseMarkdown("```js\nlet a = 1;\n```\n\n> quoted\n\n---\n")).toEqual([
      { kind: "code", text: "let a = 1;" },
      { kind: "quote", inlines: [{ text: "quoted" }] },
      { kind: "rule" },
    ]);
  });

  it("keeps only http, https and mailto links; others become plain text", () => {
    const md =
      "[a](http://a.test) [b](HTTPS://b.test) [c](mailto:x@y.test) [d](javascript:alert(1)) [e](file:///C:/x) [f](ms-word:ofe|u|x) [g](rel/path.md)";
    const [para] = parseMarkdown(md);
    const links = para.kind === "para" ? para.inlines.filter((i) => i.text.trim()).map((i) => [i.text, i.link]) : [];
    expect(links).toEqual([
      ["a", "http://a.test"],
      ["b", "HTTPS://b.test"],
      ["c", "mailto:x@y.test"],
      ["d", undefined],
      ["e", undefined],
      ["f", undefined],
      ["g", undefined],
    ]);
  });
});
