// Markdown -> .docx bytes via the `docx` package (loaded lazily).
import { parseMarkdown, splitIndent, type DocBlock, type Inline } from "./markdown";
import type { ParagraphChild } from "docx";

type DocxLib = typeof import("docx");

const FONT = "Calibri";
const CODE_FONT = "Consolas";
const MAX_LIST_LEVEL = 3;

export async function renderDocx(md: string, title: string): Promise<Uint8Array> {
  const d = await import("docx");
  const blocks = parseMarkdown(md);
  const ctx = { orderedInstance: 0 };
  const children = blocks.flatMap((b) => blockNodes(d, b, ctx));
  if (!children.length) children.push(new d.Paragraph({}));

  const levels = (format: "bullet" | "decimal") =>
    Array.from({ length: MAX_LIST_LEVEL + 1 }, (_, level) => ({
      level,
      format: format === "bullet" ? d.LevelFormat.BULLET : d.LevelFormat.DECIMAL,
      text: format === "bullet" ? ["•", "◦", "▪", "•"][level] : `%${level + 1}.`,
      alignment: d.AlignmentType.START,
      style: { paragraph: { indent: { left: 720 + level * 360, hanging: 360 } } },
    }));

  const heading = (size: number) => ({
    run: { font: FONT, size: size * 2, bold: true, color: "000000" },
    paragraph: { spacing: { before: 240, after: 120 } },
  });

  const doc = new d.Document({
    title,
    creator: "ZeeChat",
    styles: {
      default: {
        document: { run: { font: FONT, size: 22 }, paragraph: { spacing: { after: 120, line: 276 } } },
        heading1: heading(22),
        heading2: heading(17),
        heading3: heading(14),
        heading4: heading(12),
        hyperlink: { run: { color: "1A5FB4", underline: { type: d.UnderlineType.SINGLE } } },
      },
    },
    numbering: {
      config: [
        { reference: "zc-bullets", levels: levels("bullet") },
        { reference: "zc-numbers", levels: levels("decimal") },
      ],
    },
    sections: [{ children }],
  });

  return new Uint8Array(await d.Packer.toArrayBuffer(doc));
}

type Ctx = { orderedInstance: number };

const HEADINGS = (d: DocxLib) =>
  ({ 1: d.HeadingLevel.HEADING_1, 2: d.HeadingLevel.HEADING_2, 3: d.HeadingLevel.HEADING_3, 4: d.HeadingLevel.HEADING_4 }) as const;

function inlineRuns(d: DocxLib, inlines: Inline[], extra: { italics?: boolean; bold?: boolean } = {}): ParagraphChild[] {
  return inlines.flatMap((i): ParagraphChild[] => {
    // "\n" (hard break) becomes a real line break so Word does not collapse it
    const parts = i.text.split("\n");
    const runs = parts.map(
      (t, idx) =>
        new d.TextRun({
          text: t,
          break: idx > 0 ? 1 : undefined,
          bold: i.bold || extra.bold || undefined,
          italics: i.italic || extra.italics || undefined,
          ...(i.code ? { font: CODE_FONT, size: 20, shading: { type: d.ShadingType.CLEAR, fill: "EEEEEE", color: "auto" } } : {}),
          ...(i.link ? { style: "Hyperlink" } : {}),
        }),
    );
    return i.link ? [new d.ExternalHyperlink({ link: i.link, children: runs })] : runs;
  });
}

function blockNodes(d: DocxLib, b: DocBlock, ctx: Ctx): (InstanceType<DocxLib["Paragraph"]> | InstanceType<DocxLib["Table"]>)[] {
  switch (b.kind) {
    case "heading":
      return [new d.Paragraph({ heading: HEADINGS(d)[b.level], children: inlineRuns(d, b.inlines) })];
    case "para":
      return [new d.Paragraph({ children: inlineRuns(d, b.inlines) })];
    case "list": {
      // a fresh numbering instance per ordered list so each restarts at 1
      const instance = b.ordered ? ++ctx.orderedInstance : undefined;
      return b.items.map((item) => {
        const { depth, inlines } = splitIndent(item);
        return new d.Paragraph({
          numbering: {
            reference: b.ordered ? "zc-numbers" : "zc-bullets",
            level: Math.min(depth, MAX_LIST_LEVEL),
            ...(instance ? { instance } : {}),
          },
          spacing: { after: 40 },
          children: inlineRuns(d, inlines),
        });
      });
    }
    case "table": {
      const cols = b.header.length;
      const cell = (inl: Inline[], header: boolean) =>
        new d.TableCell({
          shading: header ? { type: d.ShadingType.CLEAR, fill: "DDDDDD", color: "auto" } : undefined,
          margins: { top: 60, bottom: 60, left: 100, right: 100 },
          children: [new d.Paragraph({ spacing: { after: 0 }, children: inlineRuns(d, inl, { bold: header }) })],
        });
      const rows = [
        new d.TableRow({ tableHeader: true, children: b.header.map((c) => cell(c, true)) }),
        ...b.rows.map(
          (r) => new d.TableRow({ children: Array.from({ length: cols }, (_, i) => cell(r[i] ?? [], false)) }),
        ),
      ];
      return [
        new d.Table({ width: { size: 100, type: d.WidthType.PERCENTAGE }, rows }),
        new d.Paragraph({ spacing: { after: 0 } }),
      ];
    }
    case "code":
      return b.text.split("\n").map(
        (line) =>
          new d.Paragraph({
            spacing: { after: 0, line: 240 },
            shading: { type: d.ShadingType.CLEAR, fill: "F4F4F4", color: "auto" },
            children: [new d.TextRun({ text: line, font: CODE_FONT, size: 18 })],
          }),
      );
    case "quote":
      return [
        new d.Paragraph({
          indent: { left: 360 },
          border: { left: { style: d.BorderStyle.SINGLE, size: 18, color: "BBBBBB", space: 8 } },
          children: inlineRuns(d, b.inlines, { italics: true }),
        }),
      ];
    case "rule":
      return [
        new d.Paragraph({
          border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: "999999", space: 1 } },
        }),
      ];
  }
}
