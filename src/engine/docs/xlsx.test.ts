// @vitest-environment node
import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { renderXlsx } from "./xlsx";

describe("renderXlsx", () => {
  it("writes a sheet with header text, bold style, frozen header and widths", async () => {
    const bytes = await renderXlsx([
      { name: "Sales", rows: [["Name", "Qty"], ["Māori kete", 3], ["x", null], ["ok", true]] },
      { name: "Empty", rows: [] },
    ]);
    const files = unzipSync(bytes);
    expect(Object.keys(files)).toEqual(expect.arrayContaining(["xl/workbook.xml", "xl/worksheets/sheet2.xml"]));
    const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]);
    const shared = strFromU8(files["xl/sharedStrings.xml"]);
    expect(shared).toContain("Name");
    expect(shared).toContain("Māori kete");
    expect(sheet).toContain('state="frozen"');
    expect(sheet).toMatch(/<col [^>]*width="12"/); // "Māori kete" = 10 chars + 2
    expect(strFromU8(files["xl/styles.xml"])).toContain("<b/>");
  });

  it("sanitises and de-duplicates sheet names", async () => {
    const files = unzipSync(
      await renderXlsx([
        { name: "a/b:c*?", rows: [["x"]] },
        { name: "a/b:c*?", rows: [["y"]] },
      ]),
    );
    const wb = strFromU8(files["xl/workbook.xml"]);
    const names = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => m[1]);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const n of names) expect(n).not.toMatch(/[\\/:*?[\]]/);
  });

  it("rejects no sheets", async () => {
    await expect(renderXlsx([])).rejects.toThrow(/sheet/);
  });
});
