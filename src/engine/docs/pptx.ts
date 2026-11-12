// JSON slides -> .pptx bytes via pptxgenjs (loaded lazily). 16:9, one clean theme.
import { svgToPng } from "./image";

export type SlideSpec = {
  layout: "title" | "bullets" | "two-column" | "table" | "image";
  title: string;
  subtitle?: string;
  bullets?: string[];
  right?: string[];
  table?: string[][];
  /** Workspace-relative path of a png/svg. */
  image?: string;
  notes?: string;
};
export type DeckSpec = { title: string; slides: SlideSpec[] };
export type ImageLoader = (rel: string) => Promise<{ data: string }>;

const FONT = "Calibri";
const INK = "1F2933";
const ACCENT = "2563EB";
const MUTED = "52606D";
const W = 13.333;
const H = 7.5;
const MARGIN = 0.6;

function dataUrlBytes(url: string): { mime: string; text?: string; b64?: string } {
  const m = /^data:([^;,]+)((?:;[^,]*)?),(.*)$/s.exec(url);
  if (!m) throw new Error("image is not a data URL");
  return m[2].includes("base64") ? { mime: m[1], b64: m[3] } : { mime: m[1], text: decodeURIComponent(m[3]) };
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** PNG data URL for pptxgenjs; SVGs are rasterised (PowerPoint's SVG support needs a PNG fallback). */
async function pngDataUrl(raw: string): Promise<string> {
  const { mime, text, b64 } = dataUrlBytes(raw);
  if (mime !== "image/svg+xml") return raw;
  const svg = b64 !== undefined ? new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))) : text!;
  return "data:image/png;base64," + bytesToBase64(await svgToPng(svg));
}

const TABLE_ROW_H = 0.45;

/**
 * pptxgenjs sizes the table grid from the first row only, so a ragged table makes PowerPoint ask to
 * repair the file. Every row is padded to the widest; an empty table or row is refused.
 */
function squareTable(table: string[][], slideNo: number): string[][] {
  if (!table.length) throw new Error(`slide ${slideNo} (table) needs at least one row`);
  table.forEach((r, i) => {
    if (!r.length) throw new Error(`slide ${slideNo} (table): table row ${i + 1} is empty`);
  });
  const width = Math.max(...table.map((r) => r.length));
  return table.map((r) => (r.length < width ? [...r, ...Array<string>(width - r.length).fill("")] : r));
}

function bulletRuns(items: string[]) {
  return items.map((t) => ({ text: t, options: { bullet: true, breakLine: true } }));
}

export async function renderPptx(deck: DeckSpec, loadImage: ImageLoader): Promise<Uint8Array> {
  const Pptx = (await import("pptxgenjs")).default;
  const pres = new Pptx();
  pres.layout = "LAYOUT_16x9"; // 13.333 x 7.5 in
  pres.title = deck.title;

  for (const [i, s] of deck.slides.entries()) {
    const n = i + 1;
    const slide = pres.addSlide();
    const text = { fontFace: FONT, color: INK };
    if (s.layout === "title") {
      slide.addText(s.title, { ...text, x: 1, y: 2.4, w: W - 2, h: 1.5, fontSize: 44, bold: true, align: "left", valign: "bottom" });
      slide.addShape(pres.ShapeType.rect, { x: 1, y: 4.05, w: 1.5, h: 0.06, fill: { color: ACCENT }, line: { color: ACCENT } });
      if (s.subtitle) {
        slide.addText(s.subtitle, { ...text, color: MUTED, x: 1, y: 4.25, w: W - 2, h: 1, fontSize: 24, align: "left", valign: "top" });
      }
    } else {
      slide.addText(s.title, { ...text, x: MARGIN, y: 0.4, w: W - 2 * MARGIN, h: 0.9, fontSize: 32, bold: true, valign: "middle" });
      const body = { x: MARGIN, y: 1.6, w: W - 2 * MARGIN, h: H - 2.2 };
      if (s.layout === "bullets") {
        if (s.bullets?.length) slide.addText(bulletRuns(s.bullets), { ...text, ...body, fontSize: 22, valign: "top", paraSpaceAfter: 8 });
      } else if (s.layout === "two-column") {
        const colW = (body.w - 0.4) / 2;
        const col = { ...text, y: body.y, h: body.h, w: colW, fontSize: 20, valign: "top" as const, paraSpaceAfter: 8 };
        if (s.bullets?.length) slide.addText(bulletRuns(s.bullets), { ...col, x: MARGIN });
        if (s.right?.length) slide.addText(bulletRuns(s.right), { ...col, x: MARGIN + colW + 0.4 });
      } else if (s.layout === "table") {
        const table = squareTable(s.table ?? [], n);
        const cols = table[0].length;
        const rows = table.map((r, i) =>
          r.map((c) => ({
            text: c,
            options: i === 0 ? { bold: true, color: "FFFFFF", fill: { color: ACCENT } } : { color: INK },
          })),
        );
        // No `h`: pptxgenjs would spread it over the rows (very tall rows, the last one cut off).
        // Rows start at TABLE_ROW_H and grow with their text; a table taller than the slide
        // continues on new slides with its header row repeated.
        const fontSize = cols > 6 ? 12 : cols > 4 ? 14 : 16;
        slide.addTable(rows, {
          x: body.x,
          y: body.y,
          w: body.w,
          rowH: TABLE_ROW_H,
          fontFace: FONT,
          fontSize,
          border: { type: "solid", pt: 0.75, color: "CBD2D9" },
          valign: "middle",
          autoPage: true,
          autoPageRepeatHeader: true,
          autoPageHeaderRows: 1,
          autoPageSlideStartY: body.y,
        });
      } else if (s.layout === "image") {
        if (!s.image) throw new Error(`slide "${s.title}": image layout needs an image path`);
        const { data } = await loadImage(s.image);
        slide.addImage({ data: await pngDataUrl(data), ...body, sizing: { type: "contain", w: body.w, h: body.h } });
      }
    }
    if (s.notes) slide.addNotes(s.notes);
  }

  const out = await pres.write({ outputType: "uint8array" });
  return out as Uint8Array;
}
