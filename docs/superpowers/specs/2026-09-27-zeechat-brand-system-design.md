# ZeeChat Brand System — Design Specification

Date: 2026-09-27  
Status: Approved visual direction; awaiting written-spec review

## 1. Brand intent

ZeeChat is a polished Windows AI-chat client that unifies local and hosted models. Its identity should feel intelligent, confident, modern, and immediately recognizable at small app-icon sizes.

The system takes inspiration from the simplicity and recognizability of leading AI products without copying their marks. ZeeChat's original symbol is the **Signal Bloom**: a symmetrical, six-lobed conversational network with crossing internal paths and an open center.

## 2. Approved identity

### Symbol

- Name: Signal Bloom
- Construction: six rounded outer lobes connected by two diagonal internal strokes
- Rendering: open paths with round caps and joins
- Center: genuine negative space; no filled center circle
- Primary color: Electric Scarlet `#FF1744`
- Deep accent: Deep Scarlet `#D50032`
- Primary background neutrals: Ink `#141519`, Cloud `#F4F4F6`, White `#FFFFFF`
- Default symbol treatment: Electric Scarlet on a transparent background
- Reversed treatment: white symbol on Electric Scarlet or Ink
- No gradients in the core logo files

### Wordmark

- Text: `ZeeChat`
- Typeface direction: Segoe UI / modern geometric system sans, bold weight
- `Zee` uses Ink or White according to background
- `Chat` uses Electric Scarlet in the primary full-color lockup
- Optical separation between `Zee` and `Chat`: `0.13em`
- The displayed name remains `ZeeChat`; the gap is visual spacing, not a literal space in product text or filenames

### Tagline

Primary tagline: `Your models. One conversation.`

The tagline appears only in marketing and splash assets, never inside the app icon or compact logo.

## 3. Deliverable suite

All production assets will be stored under `assets/` at the repository root.

### Vector masters

- `logo/zeechat-mark.svg` — Electric Scarlet mark, transparent background
- `logo/zeechat-mark-white.svg` — white reversed mark, transparent background
- `logo/zeechat-logo-horizontal.svg` — mark plus approved wordmark
- `logo/zeechat-logo-horizontal-dark.svg` — light-background lockup
- `logo/zeechat-logo-horizontal-light.svg` — dark-background lockup
- `logo/zeechat-logo-stacked.svg` — centered vertical lockup
- `logo/zeechat-wordmark.svg` — wordmark only

### Raster logo exports

- Transparent PNG mark exports at 32, 64, 128, 256, 512, and 1024 px
- Horizontal logo PNG exports for light and dark backgrounds at 1× and 2× display sizes
- Stacked logo PNG at 1024 px

### Application icons

- `icons/zeechat.ico` containing standard Windows sizes
- PNG application icons at 16, 24, 32, 48, 64, 128, 256, 512, and 1024 px
- App icon presentation: rounded Ink tile containing the Electric Scarlet mark
- The negative-space center remains open to the tile/background
- Small sizes may use slightly heavier strokes for optical clarity

### Web icons

- `web/favicon.ico`
- `web/favicon-16x16.png`
- `web/favicon-32x32.png`
- `web/apple-touch-icon.png` at 180×180
- `web/android-chrome-192x192.png`
- `web/android-chrome-512x512.png`
- `web/site.webmanifest`

### Marketing and product imagery

- `marketing/social-avatar.png` at 1024×1024
- `marketing/social-banner.png` at 1500×500
- `marketing/social-card.png` at 1200×630
- `marketing/splash-light.png` at 1920×1080
- `marketing/splash-dark.png` at 1920×1080
- `marketing/provider-avatar.png` at 512×512 for assistant messages and model lists

### Documentation

- `brand/zeechat-brand-sheet.png` — visual reference sheet
- `brand/README.md` — palette, usage, spacing, minimum-size, and file index
- `brand/palette.json` — machine-readable brand colors

## 4. Layout rules

- Clear space around the mark: at least one half of the center opening's diameter on every side
- Minimum digital size for the standalone mark: 16 px with an optically adjusted small-size export
- Horizontal lockup: mark at approximately the cap-height plus modest overshoot; wordmark aligned to visual center
- Stacked lockup: mark above wordmark with generous breathing room
- Never fill the center opening
- Never distort, rotate, outline, bevel, or add shadows to the vector logo masters
- Marketing imagery may use subtle glow behind the mark, but the mark itself stays flat

## 5. File and quality requirements

- SVG files must be valid, scalable, and free of embedded raster data
- PNG files must use transparency wherever the filename does not describe a background treatment
- Raster exports must preserve smooth edges and correct aspect ratios
- ICO files must contain the required embedded sizes and display correctly in Windows Explorer
- Exact wordmark text must be `ZeeChat`
- No watermarks, stock imagery, third-party trademarks, or derivative ChatGPT geometry

## 6. Verification

Before completion:

1. Inspect the master SVG and all major marketing compositions visually.
2. Verify raster dimensions and alpha channels programmatically.
3. Verify the ICO embedded-size set.
4. Confirm every file listed in this specification exists.
5. Confirm the open center remains visible at 16, 32, and 48 px.
6. Confirm the `0.13em` optical gap is represented consistently in every wordmark lockup.

