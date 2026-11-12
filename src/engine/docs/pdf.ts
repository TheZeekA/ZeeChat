// Markdown -> PDF bytes via pdfmake (bundled Roboto, loaded lazily).
import type { Content, ContentText, TDocumentDefinitions } from "pdfmake/interfaces";
import { parseMarkdown, splitIndent, type DocBlock, type Inline } from "./markdown";

const CM = 28.3465;
const HEADING_SIZE = { 1: 22, 2: 17, 3: 14, 4: 12 } as const;
const LINK_COLOR = "#1a5fb4";
const FILL = "#eeeeee";

type Run = ContentText;

function runs(inlines: Inline[]): Run[] {
  if (!inlines.length) return [{ text: " " }];
  return inlines.map((i) => {
    const r: Run = { text: i.text };
    if (i.bold) r.bold = true;
    if (i.italic) r.italics = true;
    if (i.code) {
      r.background = FILL;
      r.fontSize = 10;
    }
    if (i.link) {
      r.link = i.link;
      r.color = LINK_COLOR;
      r.decoration = "underline";
    }
    return r;
  });
}

function blockContent(b: DocBlock): Content {
  switch (b.kind) {
    case "heading":
      return {
        text: runs(b.inlines),
        fontSize: HEADING_SIZE[b.level],
        bold: true,
        margin: [0, b.level === 1 ? 6 : 12, 0, 6],
      } as Content;
    case "para":
      return { text: runs(b.inlines), margin: [0, 0, 0, 8] };
    case "list": {
      const items = b.items.map((item) => {
        const { depth, inlines } = splitIndent(item);
        return { text: runs(inlines), margin: [depth * 16, 0, 0, 2] };
      });
      return (b.ordered ? { ol: items, margin: [0, 0, 0, 8] } : { ul: items, margin: [0, 0, 0, 8] }) as Content;
    }
    case "table": {
      const head = b.header.map((c) => ({ text: runs(c), bold: true, fillColor: "#dddddd" }));
      const body = b.rows.map((row) =>
        // ragged rows are padded so pdfmake sees a rectangular table
        head.map((_, i) => ({ text: runs(row[i] ?? []) })),
      );
      return {
        table: { headerRows: 1, widths: head.map(() => "*"), body: [head, ...body] },
        layout: {
          hLineColor: () => "#bbbbbb",
          vLineColor: () => "#bbbbbb",
          paddingLeft: () => 6,
          paddingRight: () => 6,
          paddingTop: () => 4,
          paddingBottom: () => 4,
        },
        margin: [0, 0, 0, 10],
      } as Content;
    }
    case "code":
      return {
        table: {
          widths: ["*"],
          body: [[{ text: b.text, fontSize: 9, preserveLeadingSpaces: true, fillColor: "#f4f4f4" }]],
        },
        layout: { hLineWidth: () => 0, vLineWidth: () => 0, paddingLeft: () => 8, paddingTop: () => 6, paddingBottom: () => 6 },
        margin: [0, 0, 0, 10],
      } as Content;
    case "quote":
      return {
        table: { widths: ["*"], body: [[{ text: runs(b.inlines), italics: true, color: "#555555" }]] },
        layout: {
          hLineWidth: () => 0,
          vLineWidth: (i: number) => (i === 0 ? 3 : 0),
          vLineColor: () => "#bbbbbb",
          paddingLeft: () => 10,
          paddingTop: () => 2,
          paddingBottom: () => 2,
        },
        margin: [0, 0, 0, 8],
      } as Content;
    case "rule":
      return {
        canvas: [{ type: "line", x1: 0, y1: 0, x2: 481.9, y2: 0, lineWidth: 0.75, lineColor: "#999999" }],
        margin: [0, 6, 0, 10],
      } as Content;
  }
}

/** The pdfmake document definition for a Markdown document (exported for tests). */
export function buildPdfDefinition(md: string, title: string): TDocumentDefinitions {
  return {
    info: { title },
    pageSize: "A4",
    pageMargins: [2 * CM, 2 * CM, 2 * CM, 2 * CM],
    defaultStyle: { font: "Roboto", fontSize: 11, lineHeight: 1.25 },
    content: parseMarkdown(md).map(blockContent),
    footer: (currentPage: number, pageCount: number) => ({
      text: `${currentPage} / ${pageCount}`,
      alignment: "center",
      fontSize: 9,
      color: "#777777",
      margin: [0, 18, 0, 0],
    }),
  };
}

export async function renderPdf(md: string, title: string): Promise<Uint8Array> {
  const [pdfMakeMod, vfsMod] = await Promise.all([
    import("pdfmake/build/pdfmake"),
    import("pdfmake/build/vfs_fonts"),
  ]);
  const pdfMake = pdfMakeMod.default;
  const vfs = vfsMod.default;
  pdfMake.addVirtualFileSystem(vfs);
  const buf = await pdfMake.createPdf(buildPdfDefinition(md, title)).getBuffer();
  return new Uint8Array(buf);
}
