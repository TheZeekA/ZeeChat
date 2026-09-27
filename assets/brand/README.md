# ZeeChat brand guide

The ZeeChat identity pairs the symmetrical **Signal Bloom** mark with the exact **ZeeChat** wordmark. Start with the vector artwork in the logo folder; use the exports and platform files below when a raster file is required. The [brand sheet](zeechat-brand-sheet.png) is a visual reference, while [manifest.json](manifest.json) is the machine-readable inventory.

## Logo

The approved mark uses the supplied outer silhouette and four short diagonal inner strokes. Its center is a true opening: no filled shape, backing disk, or crossing stroke may close it. Keep the silhouette symmetrical and the round stroke caps and joins intact. The wordmark reads **ZeeChat**, with `Zee` and `Chat` in separate text runs. The optical gap after Zee is exactly `0.13em`; do not tighten or widen it.

Use the horizontal lockup for ordinary headers, the stacked lockup for square spaces, and the standalone mark for compact places. The `-dark` horizontal variant has dark Ink `Zee` and Electric Scarlet `Chat` for a light ground. The `-light` variant has White `Zee` and Electric Scarlet `Chat` for an Ink ground. Use the white mark only when Scarlet would lose contrast. Keep the mark and wordmark proportions supplied in the files.

## Color

| Core color | Hex | Use |
| --- | --- | --- |
| Electric Scarlet | `#FF1744` | Primary mark and `Chat` wordmark |
| Deep Scarlet | `#D50032` | Supporting accent |
| Ink | `#141519` | Dark ground, `Zee` on light backgrounds, icon tile |
| Cloud | `#F4F4F6` | Light ground |
| White | `#FFFFFF` | Reversed mark and `Zee` on dark backgrounds |

The social card may shade from Ink to `#0D0E11`. That endpoint is a **supporting marketing shade**, not a sixth core palette color. Prefer Electric Scarlet on Ink, White, or Cloud; use the supplied light and dark lockups for their intended grounds. Avoid placing the Scarlet mark on Deep Scarlet or another low-contrast background.

## Clear space

Keep empty space of at least one quarter of the mark's rendered height on every side of the standalone mark or lockup. Measure from the outermost visible stroke, not the SVG viewBox. For a lockup, apply the same distance around the entire combined silhouette. The supplied icon tiles include their own interior breathing room; do not crop them to the mark.

## Minimum size

The approved lower bound for the mark is **16 × 16 px** when it receives the small-size optical adjustment that keeps the center open. Start from the canonical SVG for vector use; at 16 px, shorten the inner strokes as in the supplied `assets/icons/zeechat-16.png` application treatment. The supplied transparent raster mark begins at **32 × 32 px** (`assets/logo/png/zeechat-mark-32.png`), so use it at 32 px or larger rather than shrinking it to 16 px. The 24, 32, and 48 px application icons also have their own adjusted exports. Use a horizontal lockup at 32 px or larger in height; below that, use the small-size mark treatment instead of shrinking the wordmark.

## Incorrect usage

Do not close or fill the center, redraw or distort the outer silhouette, rotate the mark, alter its stroke width or rounded joins, add effects or gradients to the mark, recolor individual strokes, or change the `0.13em` wordmark gap. Do not stretch, clip, crowd, or place the identity on a background with inadequate contrast. Do not substitute a different capitalization or invent a new lockup.

The approved tagline is **“Your models. One conversation.”** Keep its wording, sentence case, and punctuation. It may sit below a lockup in marketing layouts, with enough separation to remain a supporting line. It is not part of the logo artwork; omit it at icon scale or whenever it would become illegible. Do not put the tagline inside the mark.

## File index

All paths below are relative to the repository root. Each delivered file appears once in the manifest.

### Brand references

- `assets/brand/README.md` — this guide
- `assets/brand/manifest.json` — required files and validation metadata
- `assets/brand/palette.json` — five core colors
- `assets/brand/marketing-contact-sheet.png` — marketing layouts overview
- `assets/brand/zeechat-brand-sheet.png` — 1920 × 1080 final visual reference

### Vector logo

- `assets/logo/zeechat-mark.svg` — Scarlet mark
- `assets/logo/zeechat-mark-white.svg` — White mark
- `assets/logo/zeechat-wordmark.svg` — wordmark
- `assets/logo/zeechat-logo-horizontal.svg` — primary horizontal lockup
- `assets/logo/zeechat-logo-horizontal-dark.svg` — dark-text lockup for light grounds
- `assets/logo/zeechat-logo-horizontal-light.svg` — light-text lockup for dark grounds
- `assets/logo/zeechat-logo-stacked.svg` — square lockup

### Raster logo

- `assets/logo/png/zeechat-mark-32.png`
- `assets/logo/png/zeechat-mark-64.png`
- `assets/logo/png/zeechat-mark-128.png`
- `assets/logo/png/zeechat-mark-256.png`
- `assets/logo/png/zeechat-mark-512.png`
- `assets/logo/png/zeechat-mark-1024.png`
- `assets/logo/png/zeechat-logo-horizontal-dark-1x.png`
- `assets/logo/png/zeechat-logo-horizontal-dark-2x.png`
- `assets/logo/png/zeechat-logo-horizontal-light-1x.png`
- `assets/logo/png/zeechat-logo-horizontal-light-2x.png`
- `assets/logo/png/zeechat-logo-stacked-1024.png`

### Application icons

- `assets/icons/zeechat-16.png`
- `assets/icons/zeechat-24.png`
- `assets/icons/zeechat-32.png`
- `assets/icons/zeechat-48.png`
- `assets/icons/zeechat-64.png`
- `assets/icons/zeechat-128.png`
- `assets/icons/zeechat-256.png`
- `assets/icons/zeechat-512.png`
- `assets/icons/zeechat-1024.png`
- `assets/icons/zeechat.ico` — multi-resolution Windows icon

### Web icons

- `assets/web/favicon.ico`
- `assets/web/favicon-16x16.png`
- `assets/web/favicon-32x32.png`
- `assets/web/apple-touch-icon.png`
- `assets/web/android-chrome-192x192.png`
- `assets/web/android-chrome-512x512.png`
- `assets/web/site.webmanifest` — icon references and theme color

### Marketing imagery

- `assets/marketing/social-avatar.png`
- `assets/marketing/social-banner.png`
- `assets/marketing/social-card.png`
- `assets/marketing/splash-light.png`
- `assets/marketing/splash-dark.png`
- `assets/marketing/provider-avatar.png`
