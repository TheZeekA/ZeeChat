// SVG validation and SVG -> PNG rasterisation (webview canvas at runtime).

const SVG_NS = "http://www.w3.org/2000/svg";

const ELEMENTS = new Set(
  ("svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath title desc " +
    "linearGradient radialGradient stop clipPath mask pattern marker image a style " +
    "filter feBlend feColorMatrix feComposite feFlood feGaussianBlur feMerge feMergeNode feMorphology feOffset feDropShadow").split(" "),
);

const ATTRIBUTES = new Set(
  ("id class style xmlns xmlns:xlink xml:space version viewBox preserveAspectRatio width height x y x1 y1 x2 y2 " +
    "cx cy r rx ry fx fy d points transform dx dy rotate textLength lengthAdjust href xlink:href " +
    "fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray " +
    "stroke-dashoffset stroke-miterlimit opacity color display visibility overflow " +
    "font-family font-size font-weight font-style font-variant letter-spacing word-spacing text-anchor text-decoration " +
    "dominant-baseline alignment-baseline baseline-shift writing-mode direction " +
    "clip-path clip-rule mask filter marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient " +
    "gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity " +
    "patternUnits patternContentUnits patternTransform clipPathUnits maskUnits maskContentUnits " +
    "in in2 result stdDeviation mode type values operator k1 k2 k3 k4 flood-color flood-opacity radius " +
    "filterUnits primitiveUnits slope intercept amplitude exponent startOffset method spacing side").split(" "),
);

/** A reference is safe only if it points inside the document or at an embedded image. */
const safeRef = (v: string) => /^\s*#/.test(v) || /^\s*data:image\//i.test(v);

/** Drops @import rules, and any url() that is not #fragment or data:image/. */
function cleanCss(css: string): string {
  return css
    .replace(/@import\b[^;{}]*(;|$)/gi, "")
    // The lookahead covers the spaces and optional quote itself (nothing before it can backtrack),
    // so url("#g") is kept and url("http:…") is not.
    .replace(/url\((?!\s*['"]?\s*(?:#|data:image\/))[^)]*\)/gi, "none")
    .replace(/(javascript|vbscript)\s*:/gi, "")
    .replace(/expression\s*\(/gi, "(");
}

function cleanElement(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name;
    if (!ATTRIBUTES.has(name)) {
      el.removeAttribute(name);
    } else if (name === "href" || name === "xlink:href") {
      if (!safeRef(attr.value)) el.removeAttribute(name);
    } else if (!name.startsWith("xmlns")) {
      const value = cleanCss(attr.value);
      if (/(javascript|vbscript)\s*:/i.test(attr.value)) el.removeAttribute(name);
      else if (value !== attr.value) el.setAttribute(name, value);
    }
  }
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1) {
      const c = child as Element;
      if (c.namespaceURI !== SVG_NS || !ELEMENTS.has(c.localName)) c.remove();
      else cleanElement(c);
    } else if (child.nodeType === 3 || child.nodeType === 4) {
      if (el.localName === "style") child.textContent = cleanCss(child.textContent ?? "");
    } else {
      child.remove(); // comments, processing instructions
    }
  }
}

/**
 * Parses the SVG and rebuilds it from an element/attribute allowlist: no scripts, event handlers,
 * foreignObject, animation or external references (only #fragment and data:image/ survive).
 * Returns the serialised SVG; throws if it is not well-formed SVG. Needs DOMParser (webview / jsdom).
 */
export function validateSvg(svg: string): string {
  if (!/<svg[\s>/:]/i.test(svg)) throw new Error("not an SVG: expected a root <svg> element");
  if (/<!(DOCTYPE|ENTITY)/i.test(svg)) throw new Error("SVG must not contain a DOCTYPE or entities");
  // Models often omit the namespace, which makes the parser produce non-SVG elements.
  const src = /<svg\b[^>]*\sxmlns\s*=/i.test(svg) ? svg : svg.replace(/<svg\b/i, `<svg xmlns="${SVG_NS}"`);
  const doc = new DOMParser().parseFromString(src, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || doc.getElementsByTagName("parsererror").length || root.localName !== "svg" || root.namespaceURI !== SVG_NS) {
    throw new Error("not a valid SVG document");
  }
  cleanElement(root);
  return new XMLSerializer().serializeToString(root);
}

export type Rasterizer = (svg: string, scale: number) => Promise<Uint8Array>;

let rasterizer: Rasterizer | null = null;

/** Swap the rasteriser (tests). Pass null to restore the canvas default. */
export function setRasterizer(fn: Rasterizer | null): void {
  rasterizer = fn;
}

/** Longest side of a rasterised image, in pixels. */
export const MAX_RASTER_SIDE = 4096;

/** Pixel size for an SVG of `w`×`h` at `scale`: both sides by one factor, the long side capped. */
export function rasterSize(w: number, h: number, scale: number): { width: number; height: number } {
  let width = w * scale;
  let height = h * scale;
  const long = Math.max(width, height);
  if (long > MAX_RASTER_SIDE) {
    width *= MAX_RASTER_SIDE / long;
    height *= MAX_RASTER_SIDE / long;
  }
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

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
  const { width, height } = rasterSize(w, h, scale);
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
