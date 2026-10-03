// App icon styles the user can pick in Settings → General, drawn from the Signal Bloom mark.
// The SVG is rasterised in the webview and handed to Rust (`apply_app_icon`) as PNGs.

import { BRAND } from "./Brand";

export type AppIconVariant = "classic" | "light" | "symbol";

export interface AppIconChoice {
  variant: AppIconVariant;
  /** Mark colour for the "symbol" variant (hex). Ignored by the tile variants. */
  color: string;
}

export const DEFAULT_APP_ICON: AppIconChoice = { variant: "classic", color: BRAND.scarlet };

export const SYMBOL_SWATCHES = ["#FF1744", "#FFFFFF", "#141519", "#2979FF", "#00C853", "#AA00FF", "#FF9100", "#FFD600"];

/** PNG sizes packed into the .ico (Windows picks per DPI/context). */
export const ICON_SIZES = [16, 24, 32, 48, 64, 256];

const MARK_PATHS =
  '<path d="M80 22c19 0 31 15 31 31 16-1 31 11 31 30s-14 31-31 31c0 17-13 30-31 30s-31-13-31-30c-17 0-31-13-31-31s15-31 31-30c0-17 12-31 31-31Z"/>' +
  '<path d="M52 55L69 72M91 94L108 111M108 54L91 71.3M69 93.7L52 111"/>';

// Tile geometry measured from assets/icons/zeechat-1024.png: the mark spans ~68% of the tile.
const TILE_RADIUS = 35;
const TILE_MARK_SCALE = 0.8;
// Symbol on its own: thicker stroke, scaled up so the mark fills the canvas like a tile does.
const SYMBOL_STROKE = 18;
const SYMBOL_MARK_SCALE = 1.08;

function mark(stroke: string, strokeWidth: number, scale: number, cy: number): string {
  return (
    `<g transform="translate(80 ${cy}) scale(${scale}) translate(-80 -83)" fill="none" stroke="${stroke}" ` +
    `stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${MARK_PATHS}</g>`
  );
}

/** Self-contained SVG (160×160 viewBox) for an icon choice. */
export function appIconSvg(choice: AppIconChoice, size = 160): string {
  let body: string;
  if (choice.variant === "symbol") {
    body = mark(normalizeHex(choice.color) ?? BRAND.scarlet, SYMBOL_STROKE, SYMBOL_MARK_SCALE, 80);
  } else {
    const fill = choice.variant === "light" ? "#FFFFFF" : BRAND.ink;
    body = `<rect width="160" height="160" rx="${TILE_RADIUS}" fill="${fill}"/>` + mark(BRAND.scarlet, 12, TILE_MARK_SCALE, 82);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 160 160">${body}</svg>`;
}

/** "#abc" / "#AABBCC" → "#AABBCC"; anything else → undefined. */
export function normalizeHex(v: string): string | undefined {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return undefined;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${h.toUpperCase()}`;
}

/** Rasterises the icon at each size and returns base64 PNGs (no data: prefix). */
export async function renderAppIconPngs(choice: AppIconChoice, sizes = ICON_SIZES): Promise<{ size: number; png: string }[]> {
  const out: { size: number; png: string }[] = [];
  for (const size of sizes) {
    const svg = appIconSvg(choice, size);
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable");
    ctx.drawImage(img, 0, 0, size, size);
    out.push({ size, png: canvas.toDataURL("image/png").split(",")[1] });
  }
  return out;
}
