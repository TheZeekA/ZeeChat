"""Render the NSIS installer bitmaps from the brand PNG assets.

Produces ``src-tauri/installer/{sidebar,header,uninstall-header}.bmp`` at 3x
the size NSIS lays the controls out at (sidebar 164x314, header 150x57 at
96 DPI). The installer hooks (``src-tauri/installer/hooks.nsh``) resample
them down to the real control size at runtime with a box filter, so a large
source keeps the logo crisp on DPI-scaled displays.

Run from the repo root: ``python scripts/installer-bitmaps.py`` (needs Pillow).
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image

SCALE = 3
BACKGROUND = (20, 21, 25, 255)  # brand ink, matches the app chrome
SIDEBAR_SIZE = (164 * SCALE, 314 * SCALE)
HEADER_SIZE = (150 * SCALE, 57 * SCALE)

ROOT = Path(__file__).resolve().parent.parent
LOGO_DIR = ROOT / "assets" / "logo" / "png"
OUT_DIR = ROOT / "src-tauri" / "installer"

# Bounding boxes inside the source PNGs (left, top, right, bottom).
STACKED_MARK = (372, 211, 652, 487)
STACKED_WORDMARK = (141, 642, 803, 771)
HORIZONTAL_LOGO = (89, 82, 987, 245)


def _fit_width(layer: Image.Image, width: int) -> Image.Image:
    """Resize a layer to the given width, keeping its aspect ratio."""
    height = round(layer.height * width / layer.width)
    return layer.resize((width, height), Image.Resampling.LANCZOS)


def _fit_height(layer: Image.Image, height: int) -> Image.Image:
    """Resize a layer to the given height, keeping its aspect ratio."""
    width = round(layer.width * height / layer.height)
    return layer.resize((width, height), Image.Resampling.LANCZOS)


def _ink_to_white(layer: Image.Image) -> Image.Image:
    """Turn the dark ink pixels of a logo layer white, leaving the red and alpha alone.

    The stacked logo is drawn for light backgrounds, so its "Zee" is ink
    coloured. The alpha channel carries the anti-aliasing, so swapping the
    colour of every dark pixel keeps the edges smooth.
    """
    dark = layer.convert("RGB").convert("L").point([255 if v < 80 else 0 for v in range(256)])
    white = Image.new("RGBA", layer.size, (255, 255, 255, 255))
    white.putalpha(layer.getchannel("A"))
    return Image.composite(white, layer, dark)


def _paste_centred_x(canvas: Image.Image, layer: Image.Image, top: int) -> None:
    """Alpha-composite ``layer`` onto ``canvas`` (mutated), horizontally centred."""
    left = (canvas.width - layer.width) // 2
    canvas.alpha_composite(layer, (left, top))


def render_sidebar(stacked: Image.Image) -> Image.Image:
    """Welcome/finish page sidebar: mark above the wordmark, centred on ink."""
    width, height = SIDEBAR_SIZE
    canvas = Image.new("RGBA", SIDEBAR_SIZE, BACKGROUND)

    mark = _fit_width(stacked.crop(STACKED_MARK), round(width * 0.52))
    wordmark = _fit_width(_ink_to_white(stacked.crop(STACKED_WORDMARK)), round(width * 0.74))
    gap = round(height * 0.05)

    block_height = mark.height + gap + wordmark.height
    top = (height - block_height) // 2
    _paste_centred_x(canvas, mark, top)
    _paste_centred_x(canvas, wordmark, top + mark.height + gap)
    return canvas


def render_header(horizontal: Image.Image) -> Image.Image:
    """Inner page header: horizontal logo, left aligned and vertically centred."""
    width, height = HEADER_SIZE
    canvas = Image.new("RGBA", HEADER_SIZE, BACKGROUND)
    logo = _fit_height(horizontal.crop(HORIZONTAL_LOGO), round(height * 0.27))
    canvas.alpha_composite(logo, (round(width * 0.12), (height - logo.height) // 2))
    return canvas


def save_bmp(image: Image.Image, path: Path) -> None:
    """Write a 24-bit uncompressed BMP, the only format NSIS loads without plugins."""
    image.convert("RGB").save(path, format="BMP")


def main() -> None:
    """Render and write all three installer bitmaps."""
    stacked = Image.open(LOGO_DIR / "zeechat-logo-stacked-1024.png").convert("RGBA")
    horizontal = Image.open(LOGO_DIR / "zeechat-logo-horizontal-light-2x.png").convert("RGBA")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    save_bmp(render_sidebar(stacked), OUT_DIR / "sidebar.bmp")
    header = render_header(horizontal)
    save_bmp(header, OUT_DIR / "header.bmp")
    save_bmp(header, OUT_DIR / "uninstall-header.bmp")
    for name in ("sidebar.bmp", "header.bmp", "uninstall-header.bmp"):
        with Image.open(OUT_DIR / name) as written:
            print(f"{name}: {written.width}x{written.height} {written.mode}")


if __name__ == "__main__":
    main()
