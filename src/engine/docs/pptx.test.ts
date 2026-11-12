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
});
