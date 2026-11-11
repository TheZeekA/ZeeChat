import { describe, expect, it } from "vitest";
import { GLYPHS } from "../theme/glyphs";
import { plain, textWidth } from "./lines";
import { codeBlocks, markdownLines, type CodeBlock } from "./Markdown";

describe("code blocks and the copy hint", () => {
  const md = "text\n\n```ts\n\tconst a = 1;\n\n```\n\n~~~\nplain\n~~~\n";

  it("collects raw blocks and tags their rows", () => {
    const codes: CodeBlock[] = [];
    const rows = markdownLines(md, GLYPHS.fancy, { width: 40, codes, blockPrefix: "x:" });
    expect(codes).toEqual([
      { id: "x:0", lang: "ts", code: "\tconst a = 1;\n" },
      { id: "x:1", code: "plain" },
    ]);
    const tagged = rows.map((r) => r.find((s) => s.block)?.block);
    // top, "const a = 1;", the empty line, bottom
    expect(tagged.filter((b) => b === "x:0")).toHaveLength(4);
    expect(tagged.filter((b) => b === "x:1")).toHaveLength(3);
    expect(tagged[0]).toBeUndefined();
    expect(codeBlocks(md).map((b) => ({ lang: b.lang, code: b.code }))).toEqual([{ lang: "ts", code: "\tconst a = 1;\n" }, { code: "plain" }]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(codeBlocks("```js\na\nb").map((b) => b.code)).toEqual(["a\nb"]);
  });

  const head = (w: number, hint?: string) => plain(markdownLines("```ts\nx\n```", GLYPHS.fancy, { width: w, ...(hint ? { copyHint: hint } : {}) })[0]);

  it("shows the hint at the right end of the header when it fits", () => {
    const h = head(40, "click to copy");
    expect(h.endsWith(" click to copy ")).toBe(true);
    expect(textWidth(h)).toBe(40);
    expect(head(40)).not.toContain("click");
    expect(head(40, "/copy")).toContain(" /copy ");
  });

  it("drops the hint when there isn't room for it and three dashes", () => {
    // width - 3 - label(" ts " = 4) must be at least 15 + 3.
    expect(head(25, "click to copy")).toContain("click to copy");
    expect(head(24, "click to copy")).not.toContain("click");
    expect(textWidth(head(24, "click to copy"))).toBe(24);
  });
});
