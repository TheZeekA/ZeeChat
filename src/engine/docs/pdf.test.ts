// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildPdfDefinition, renderPdf } from "./pdf";

const MD = "# Kia ora\n\nMāori **text** with a [link](https://x.test).\n\n- one\n  - two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n";

describe("renderPdf", () => {
  it("returns PDF bytes", async () => {
    const bytes = await renderPdf(MD, "Doc");
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(1000);
  });

  it("renders a document with several pages", async () => {
    const long = Array.from({ length: 120 }, (_, i) => `Paragraph ${i} Māori`).join("\n\n");
    const bytes = await renderPdf(long, "Long");
    expect(new TextDecoder("latin1").decode(bytes)).toMatch(/\/Type \/Pages/);
  });

  it("builds an A4 definition with the spec sizes and Māori text", () => {
    const def = buildPdfDefinition(MD, "Doc");
    expect(def.pageSize).toBe("A4");
    expect(def.pageMargins).toEqual([expect.closeTo(56.69, 1), expect.any(Number), expect.any(Number), expect.any(Number)]);
    expect(def.defaultStyle).toMatchObject({ font: "Roboto", fontSize: 11 });
    const json = JSON.stringify(def.content);
    expect(json).toContain("Māori");
    expect(json).toContain('"fontSize":22');
    expect(json).toContain("fillColor");
    const footer = (def.footer as (p: number, n: number) => { text: string })(2, 5);
    expect(footer.text).toBe("2 / 5");
  });
});
