// SVG validation and SVG -> PNG rasterisation (webview canvas at runtime).

/** Strips <script> blocks and on*= handlers; requires a root <svg. Returns the cleaned SVG. */
export function validateSvg(svg: string): string {
  if (!/<svg[\s>/]/i.test(svg)) throw new Error("not an SVG: expected a root <svg> element");
  return svg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

export type Rasterizer = (svg: string, scale: number) => Promise<Uint8Array>;

let rasterizer: Rasterizer | null = null;

/** Swap the rasteriser (tests). Pass null to restore the canvas default. */
export function setRasterizer(fn: Rasterizer | null): void {
  rasterizer = fn;
}

const MAX_PIXELS = 8192;

/** Size from width/height attributes, else viewBox, else 800x600. */
function svgSize(svg: string): { w: number; h: number } {
  const root = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const num = (attr: string) => {
    const m = new RegExp(`\\s${attr}\\s*=\\s*["']\\s*([0-9.]+)\\s*(?:px)?\\s*["']`, "i").exec(root);
    return m ? parseFloat(m[1]) : NaN;
  };
  let w = num("width");
  let h = num("height");
  const vb = /viewBox\s*=\s*["']\s*[-0-9.]+[ ,]+[-0-9.]+[ ,]+([0-9.]+)[ ,]+([0-9.]+)/i.exec(root);
  if (vb) {
    const vw = parseFloat(vb[1]);
    const vh = parseFloat(vb[2]);
    if (!(w > 0) && !(h > 0)) [w, h] = [vw, vh];
    else if (!(w > 0)) w = (h * vw) / vh;
    else if (!(h > 0)) h = (w * vh) / vw;
  }
  return { w: w > 0 ? w : 800, h: h > 0 ? h : 600 };
}

async function canvasRasterize(svg: string, scale: number): Promise<Uint8Array> {
  const { w, h } = svgSize(svg);
  const width = Math.max(1, Math.min(MAX_PIXELS, Math.round(w * scale)));
  const height = Math.max(1, Math.min(MAX_PIXELS, Math.round(h * scale)));
  // Chromium refuses to rasterise an SVG without an xmlns.
  const withNs = /<svg\b[^>]*\sxmlns\s*=/i.test(svg) ? svg : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = URL.createObjectURL(new Blob([withNs], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = new Image();
    img.width = width;
    img.height = height;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("could not render the SVG; check it is valid"));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas is unavailable");
    ctx.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) throw new Error("could not encode PNG");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function svgToPng(svg: string, scale = 2): Promise<Uint8Array> {
  return (rasterizer ?? canvasRasterize)(validateSvg(svg), scale);
}
