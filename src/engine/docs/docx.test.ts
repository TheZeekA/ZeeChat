// @vitest-environment node
import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { renderDocx } from "./docx";

const MD =
  "# Kia ora\n\nMāori **bold** [link](https://x.test)\n\n- one\n  - two\n\n1. a\n2. b\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> quote\n\n```\ncode\n```\n";

describe("renderDocx", () => {
  it("produces a zip with the required parts", async () => {
    const bytes = await renderDocx(MD, "Doc");
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    const files = unzipSync(bytes);
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining(["[Content_Types].xml", "word/document.xml", "word/styles.xml", "word/numbering.xml"]),
    );
  });

  it("uses Heading1, real lists, a table, a hyperlink and keeps Māori", async () => {
    const files = unzipSync(await renderDocx(MD, "Doc"));
    const xml = strFromU8(files["word/document.xml"]);
    expect(xml).toContain("Heading1");
    expect(xml).toContain("Māori");
    expect(xml).toContain("<w:numPr>");
    expect(xml).toContain("<w:tbl>");
    expect(xml).toContain("<w:hyperlink");
    expect(strFromU8(files["word/styles.xml"])).toContain("Calibri");
  });

  it("handles empty input", async () => {
    const files = unzipSync(await renderDocx("", "Empty"));
    expect(strFromU8(files["word/document.xml"])).toContain("<w:p");
  });
});
