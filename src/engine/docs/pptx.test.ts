// @vitest-environment node
import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { renderPptx, type DeckSpec } from "./pptx";
import { setRasterizer } from "./image";
import { stubDom } from "./test-dom";

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const deck: DeckSpec = {
  title: "Deck",
  slides: [
    { layout: "title", title: "Kia ora", subtitle: "Sub" },
    { layout: "bullets", title: "Points", bullets: ["alpha point", "beta point"], notes: "speaker notes" },
    { layout: "two-column", title: "Two", bullets: ["left one"], right: ["right one"] },
    { layout: "table", title: "Tbl", table: [["H1", "H2"], ["c1", "c2"]] },
    { layout: "image", title: "Img", image: "pic.png" },
  ],
};

describe("renderPptx", () => {
  it("builds slides with text, notes, table and image", async () => {
    const bytes = await renderPptx(deck, async () => ({ data: PNG }));
    const files = unzipSync(bytes);
    const names = Object.keys(files);
    expect(names).toContain("ppt/slides/slide5.xml");
    expect(strFromU8(files["ppt/slides/slide2.xml"])).toContain("alpha point");
    expect(strFromU8(files["ppt/slides/slide3.xml"])).toContain("right one");
    expect(strFromU8(files["ppt/slides/slide4.xml"])).toContain("c2");
    expect(names.some((n) => n.startsWith("ppt/notesSlides/"))).toBe(true);
    expect(names.some((n) => n.startsWith("ppt/media/"))).toBe(true);
  });

  it("rasterises svg images to png", async () => {
    stubDom();
    setRasterizer(async () => Uint8Array.from(atob(PNG.split(",")[1]), (c) => c.charCodeAt(0)));
    const svg =
      "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    const files = unzipSync(
      await renderPptx({ title: "d", slides: [{ layout: "image", title: "t", image: "a.svg" }] }, async () => ({
        data: svg,
      })),
    );
    expect(Object.keys(files).some((n) => n.endsWith(".png"))).toBe(true);
    expect(Object.keys(files).some((n) => n.endsWith(".svg"))).toBe(false);
    setRasterizer(null);
  });

  const tableXml = async (table: string[][]) => {
    const files = unzipSync(await renderPptx({ title: "d", slides: [{ layout: "table", title: "t", table }] }, async () => ({ data: PNG })));
    return Object.keys(files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort()
      .map((n) => strFromU8(files[n]));
  };
  const rowsOf = (xml: string) => xml.split("<a:tr ").slice(1).map((tr) => tr.split("</a:tr>")[0]);

  it("pads ragged table rows to the widest row", async () => {
    const [xml] = await tableXml([["A", "B", "C"], ["1"], ["x", "y"]]);
    expect(xml.match(/<a:gridCol /g)).toHaveLength(3);
    const rows = rowsOf(xml);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.match(/<a:tc[ >]/g)).toHaveLength(3);
  });

  it("does not stretch table rows to fill the slide", async () => {
    const [xml] = await tableXml([["A", "B"], ["1", "2"]]);
    for (const h of [...xml.matchAll(/<a:tr h="(\d+)"/g)].map((m) => Number(m[1]))) {
      expect(h).toBeLessThanOrEqual(0.6 * 914400);
    }
  });

  it("continues a long table on further slides with the header repeated", async () => {
    const table = [["Item", "Notes"], ...Array.from({ length: 40 }, (_, i) => [`row ${i + 1}`, "some words here"])];
    const slides = await tableXml(table);
    expect(slides.length).toBeGreaterThan(1);
    const text = slides.join("").replace(/<[^>]+>/g, "");
    expect(text).toMatch(/row 1(?![0-9])/);
    expect(text).toContain("row 40");
    for (const xml of slides) expect(xml).toContain(">Item<");
  });

  it("rejects an empty table or an empty row", async () => {
    await expect(tableXml([])).rejects.toThrow(/table/);
    await expect(tableXml([["A"], []])).rejects.toThrow(/row 2 is empty/);
  });

  it("uses the 13.333 x 7.5 in widescreen slide the layout is drawn for, and tables stay on the slide", async () => {
    const files = unzipSync(await renderPptx({ title: "d", slides: [{ layout: "table", title: "t", table: [["A", "B"], ...Array.from({ length: 30 }, (_, i) => [`r${i}`, "x"])] }] }, async () => ({ data: PNG })));
    const size = /<p:sldSz cx="(\d+)" cy="(\d+)"/.exec(strFromU8(files["ppt/presentation.xml"]))!;
    expect([Number(size[1]), Number(size[2])]).toEqual([12192000, 6858000]);
    for (const n of Object.keys(files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))) {
      const xml = strFromU8(files[n]);
      const frame = /<p:graphicFrame>[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/>[\s\S]*?<a:ext cx="(\d+)"/.exec(xml);
      if (!frame) continue;
      const rowsH = [...xml.matchAll(/<a:tr h="(\d+)"/g)].reduce((s, m) => s + Number(m[1]), 0);
      expect(Number(frame[2]) + rowsH).toBeLessThanOrEqual(6858000);
      expect(Number(frame[1]) + Number(frame[3])).toBeLessThanOrEqual(12192000);
    }
  });
});
