// Format detection and rendering dispatch for workspace files.
import { renderPdf } from "./pdf";
import { renderDocx } from "./docx";
import { renderXlsx, type SheetSpec } from "./xlsx";
import { renderPptx, type DeckSpec, type ImageLoader } from "./pptx";
import { svgToPng, validateSvg } from "./image";
import { stripXmlInvalid, stripXmlInvalidDeep } from "./xmlText";

export type { SheetSpec } from "./xlsx";
export type { DeckSpec, SlideSpec } from "./pptx";
export type FileFormat = "pdf" | "docx" | "xlsx" | "pptx" | "png" | "svg" | "text";

export type RenderPayload = {
  title: string;
  content?: string;
  sheets?: SheetSpec[];
  deck?: DeckSpec;
  loadImage?: ImageLoader;
};

const BINARY: Record<string, FileFormat> = { pdf: "pdf", docx: "docx", xlsx: "xlsx", pptx: "pptx", png: "png", svg: "svg" };

const TEXT_EXTS = new Set(
  ("csv tsv md markdown txt text html htm json jsonl xml yaml yml toml ini cfg conf env log " +
    "ts tsx js jsx mjs cjs py rs go java kt c cpp cc h hpp cs rb php sh bash ps1 bat sql css scss less " +
    "swift lua r pl vue svelte tex rst").split(" "),
);

/**
 * Resolve the output format and extension. An explicit `format` wins over the name's extension
 * (so `formatOf("report.docx", "pdf")` is pdf). With neither a format nor an extension the file is
 * Markdown text ("md"). Unknown extensions throw.
 */
export function formatOf(name: string, format?: string): { format: FileFormat; ext: string } {
  const fromName = /\.([^./\\]+)$/.exec(name)?.[1];
  const key = (format?.trim() || fromName || "md").replace(/^\./, "").toLowerCase();
  if (BINARY[key]) return { format: BINARY[key], ext: key };
  if (TEXT_EXTS.has(key)) return { format: "text", ext: key };
  throw new Error(`unsupported file type ".${key}"`);
}

function need<T>(v: T | undefined, what: string, fmt: string): T {
  if (v === undefined || v === null) throw new Error(`${fmt} needs ${what}`);
  return v;
}

export async function render(
  format: FileFormat,
  payload: RenderPayload,
): Promise<{ bytes: Uint8Array; source?: string }> {
  switch (format) {
    case "text":
      return { bytes: new TextEncoder().encode(need(payload.content, "content", "text")) };
    case "pdf": {
      const md = need(payload.content, "content", "pdf");
      return { bytes: await renderPdf(md, payload.title), source: md };
    }
    // Office files are XML: control characters the model sent are dropped (source included).
    case "docx": {
      const md = stripXmlInvalid(need(payload.content, "content", "docx"));
      return { bytes: await renderDocx(md, stripXmlInvalid(payload.title)), source: md };
    }
    case "xlsx": {
      const sheets = stripXmlInvalidDeep(need(payload.sheets, "sheets", "xlsx"));
      return { bytes: await renderXlsx(sheets), source: JSON.stringify(sheets) };
    }
    case "pptx": {
      const deck = stripXmlInvalidDeep(need(payload.deck, "deck", "pptx"));
      const loader: ImageLoader =
        payload.loadImage ??
        (async () => {
          throw new Error("pptx image slides need an image loader");
        });
      return { bytes: await renderPptx(deck, loader), source: JSON.stringify(deck) };
    }
    case "svg": {
      const svg = validateSvg(need(payload.content, "content", "svg"));
      return { bytes: new TextEncoder().encode(svg), source: svg };
    }
    case "png": {
      const svg = validateSvg(need(payload.content, "content", "png"));
      return { bytes: await svgToPng(svg), source: svg };
    }
  }
}
