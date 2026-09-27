# ZeeChat Brand Assets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce the complete, approved ZeeChat Electric Scarlet identity suite under the repository-root `assets/` folder.

**Architecture:** Treat the SVG masters as the single source of truth. A focused PowerShell generator invokes ImageMagick to create raster sizes, multi-resolution ICO files, and marketing canvases; a second script validates dimensions, alpha channels, required files, and the SVG invariants. Documentation and palette metadata travel with the generated assets.

**Tech Stack:** SVG 1.1, PowerShell 7, ImageMagick 7, JSON, Markdown

**Spec:** `docs/superpowers/specs/2026-09-27-zeechat-brand-system-design.md`

## Global Constraints

- Signal Bloom uses Electric Scarlet `#FF1744`, Deep Scarlet `#D50032`, Ink `#141519`, Cloud `#F4F4F6`, and White `#FFFFFF`.
- The symbol center is genuine negative space and must never contain a filled center circle.
- Primary vector masters are flat-color artwork with no gradients, shadows, bevels, or embedded raster images.
- The wordmark text is exactly `ZeeChat`; `Chat` is separated from `Zee` by an optical `0.13em` gap.
- Tagline text is exactly `Your models. One conversation.` and appears only in marketing and splash assets.
- Transparent outputs preserve alpha; background-specific assets use the named Ink, Cloud, Scarlet, or White background.
- All final deliverables live below `assets/` and must not overwrite unrelated application files.

## Review Focus

- At 16 px, the crossing strokes and open center must remain visibly separate instead of collapsing into a red blob; validation includes an alpha sample at the center pixel and a rendered contact sheet.
- SVG wordmarks opened on machines without Segoe UI must retain sensible sizing through the declared `Segoe UI, Inter, Arial, sans-serif` fallback stack.
- ICO files must contain 16, 24, 32, 48, 64, 128, and 256 px frames and remain readable by ImageMagick's identify command.
- Transparent logo PNGs must remain RGBA rather than being flattened to white or black during conversion.
- Re-running the generator must be deterministic and must modify only files listed in `assets/brand/manifest.json`.

---

### Task 1: Create canonical vector masters and machine-readable palette

**Files:**
- Create: `assets/logo/zeechat-mark.svg`
- Create: `assets/logo/zeechat-mark-white.svg`
- Create: `assets/logo/zeechat-wordmark.svg`
- Create: `assets/logo/zeechat-logo-horizontal.svg`
- Create: `assets/logo/zeechat-logo-horizontal-dark.svg`
- Create: `assets/logo/zeechat-logo-horizontal-light.svg`
- Create: `assets/logo/zeechat-logo-stacked.svg`
- Create: `assets/brand/palette.json`
- Create: `assets/brand/manifest.json`
- Create: `scripts/validate-brand-assets.ps1`

**Interfaces:**
- Consumes: approved Signal Bloom geometry from the design specification.
- Produces: canonical SVG files and `manifest.json` arrays named `requiredFiles`, `transparentPngs`, and `expectedDimensions` for later generation and validation.

- [ ] **Step 1: Write the failing manifest/SVG validation**

Create `scripts/validate-brand-assets.ps1` with assertions that every path in `requiredFiles` exists; parse every SVG as XML; assert the mark files contain `viewBox="0 0 160 160"`, `fill="none"`, round caps, `#FF1744` or `#FFFFFF`, no `<image>`, no `<filter>`, and no `<circle>`; assert every wordmark file contains the literal `ZeeChat` and `0.13em` spacing metadata.

```powershell
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content "$root/assets/brand/manifest.json" -Raw | ConvertFrom-Json
foreach ($relative in $manifest.requiredFiles) {
  if (-not (Test-Path (Join-Path $root $relative))) { throw "Missing required asset: $relative" }
}
```

- [ ] **Step 2: Run validation and confirm the expected failure**

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: FAIL naming the first missing file under `assets/logo/`.

- [ ] **Step 3: Create the SVG masters and palette**

Use the approved shared symbol paths exactly:

```xml
<path d="M80 22c19 0 31 15 31 31 16-1 31 11 31 30s-14 31-31 31c0 17-13 30-31 30s-31-13-31-30c-17 0-31-13-31-31s15-31 31-30c0-17 12-31 31-31Z"/>
<path d="M52 55l56 56M108 54l-56 57"/>
```

Set `stroke-width="12"`, `stroke-linecap="round"`, and `stroke-linejoin="round"`. Build the horizontal and stacked lockups with SVG groups; use separate `<text>` nodes for `Zee` and `Chat`, with the second node positioned to preserve the approved optical gap. Populate `palette.json` with exact hex values and semantic names.

- [ ] **Step 4: Run validation and inspect SVG masters**

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: SVG and palette checks PASS; the validator continues until it reaches not-yet-generated raster files.

- [ ] **Step 5: Commit canonical masters**

```powershell
git add assets/logo assets/brand/palette.json assets/brand/manifest.json scripts/validate-brand-assets.ps1
git commit -m "feat: add ZeeChat brand vector masters"
```

### Task 2: Generate raster logos, Windows icons, and web icons

**Files:**
- Create: `scripts/generate-brand-assets.ps1`
- Create: `assets/logo/png/zeechat-mark-{32,64,128,256,512,1024}.png`
- Create: `assets/logo/png/zeechat-logo-horizontal-dark-{1x,2x}.png`
- Create: `assets/logo/png/zeechat-logo-horizontal-light-{1x,2x}.png`
- Create: `assets/logo/png/zeechat-logo-stacked-1024.png`
- Create: `assets/icons/zeechat-{16,24,32,48,64,128,256,512,1024}.png`
- Create: `assets/icons/zeechat.ico`
- Create: `assets/web/favicon.ico`
- Create: `assets/web/favicon-16x16.png`
- Create: `assets/web/favicon-32x32.png`
- Create: `assets/web/apple-touch-icon.png`
- Create: `assets/web/android-chrome-192x192.png`
- Create: `assets/web/android-chrome-512x512.png`
- Create: `assets/web/site.webmanifest`

**Interfaces:**
- Consumes: canonical SVG masters and `assets/brand/manifest.json` from Task 1.
- Produces: `Invoke-SvgExport -Source string -Output string -Width int -Height int` and `New-AppIcon -Size int -Output string`, plus all raster/icon deliverables.

- [ ] **Step 1: Extend validation with dimension, alpha, and ICO tests**

For each `expectedDimensions` entry, run `magick identify -format "%w,%h,%[channels]"`; compare width and height exactly and require an alpha-capable channel string for every entry in `transparentPngs`. Run `magick identify assets/icons/zeechat.ico` and assert frames 16, 24, 32, 48, 64, 128, and 256 are present.

- [ ] **Step 2: Run validation and confirm raster failures**

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: FAIL with missing `assets/logo/png/zeechat-mark-32.png`.

- [ ] **Step 3: Implement deterministic raster and icon generation**

Create `scripts/generate-brand-assets.ps1`. Use `magick -background none <svg> -resize <size>x<size> <png>` for transparent logo renders. Construct app icons as rounded Ink tiles with the Electric Scarlet mark centered at 68% of canvas width. Use a heavier small-size source at 16, 24, 32, and 48 px to preserve the open center. Assemble `zeechat.ico` from the seven required frames and `favicon.ico` from 16, 32, and 48 px frames. Write the manifest with name `ZeeChat`, short name `ZeeChat`, display `standalone`, theme color `#141519`, and background color `#141519`.

- [ ] **Step 4: Generate and validate icons**

Run: `pwsh -File scripts/generate-brand-assets.ps1`

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: all logo PNG, app-icon, web-icon, alpha, dimension, and ICO tests PASS; marketing files remain the only missing entries.

- [ ] **Step 5: Commit raster and icon assets**

```powershell
git add scripts/generate-brand-assets.ps1 assets/logo/png assets/icons assets/web
git commit -m "feat: generate ZeeChat application and web icons"
```

### Task 3: Create marketing, splash, and provider imagery

**Files:**
- Create: `assets/marketing/social-avatar.png`
- Create: `assets/marketing/social-banner.png`
- Create: `assets/marketing/social-card.png`
- Create: `assets/marketing/splash-light.png`
- Create: `assets/marketing/splash-dark.png`
- Create: `assets/marketing/provider-avatar.png`
- Modify: `scripts/generate-brand-assets.ps1`
- Modify: `assets/brand/manifest.json`
- Modify: `scripts/validate-brand-assets.ps1`

**Interfaces:**
- Consumes: `Invoke-SvgExport`, `New-AppIcon`, palette values, and vector masters from Tasks 1–2.
- Produces: exact-size marketing PNGs and centered/safe-area placement validated by the manifest.

- [ ] **Step 1: Add failing marketing-dimension tests**

Add expected dimensions: avatar 1024×1024, banner 1500×500, social card 1200×630, splash screens 1920×1080, and provider avatar 512×512. Add an ImageMagick center-pixel check requiring the provider avatar's center to remain the Ink background, proving the negative-space opening is present.

- [ ] **Step 2: Run validation and confirm the expected failure**

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: FAIL with missing `assets/marketing/social-avatar.png`.

- [ ] **Step 3: Implement marketing compositions**

Generate flat, deterministic canvases:

- Social avatar: Ink square, centered Electric Scarlet Signal Bloom.
- Social banner: Ink background, mark at left, spaced ZeeChat wordmark and tagline at right, all inside a 90 px safe margin.
- Social card: subtle Ink-to-near-black background, centered lockup, tagline below.
- Splash light: Cloud background, centered mark and wordmark, tagline below.
- Splash dark: Ink background, centered Electric Scarlet mark and white/scarlet wordmark.
- Provider avatar: Ink rounded tile with centered Electric Scarlet mark and open center.

- [ ] **Step 4: Generate, validate, and inspect a contact sheet**

Run: `pwsh -File scripts/generate-brand-assets.ps1`

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Run: `magick montage assets/marketing/*.png -thumbnail 480x270 -tile 2x3 -geometry +20+20 assets/brand/marketing-contact-sheet.png`

Expected: all dimension and center-opening checks PASS; the contact sheet shows consistent placement and no clipped wordmarks.

- [ ] **Step 5: Commit marketing assets**

```powershell
git add scripts/generate-brand-assets.ps1 scripts/validate-brand-assets.ps1 assets/marketing assets/brand/manifest.json assets/brand/marketing-contact-sheet.png
git commit -m "feat: add ZeeChat marketing brand imagery"
```

### Task 4: Publish brand guide and final visual reference

**Files:**
- Create: `assets/brand/README.md`
- Create: `assets/brand/zeechat-brand-sheet.png`
- Modify: `assets/brand/manifest.json`
- Modify: `scripts/generate-brand-assets.ps1`
- Modify: `scripts/validate-brand-assets.ps1`

**Interfaces:**
- Consumes: every completed asset family and palette metadata.
- Produces: the human-readable file index and a final visual brand sheet; no later task depends on unpublished internal interfaces.

- [ ] **Step 1: Add failing documentation and complete-manifest checks**

Require `README.md` to include the headings `Logo`, `Color`, `Clear space`, `Minimum size`, `Incorrect usage`, and `File index`. Require the final manifest to enumerate every delivered file exactly once and reject paths outside `assets/`.

- [ ] **Step 2: Run validation and confirm documentation failure**

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Expected: FAIL naming the missing brand guide or brand sheet.

- [ ] **Step 3: Create the guide and brand sheet**

Document the approved palette, mark construction, open-center requirement, `0.13em` wordmark gap, clear space, 16 px minimum size, background combinations, tagline rules, prohibited treatments, and every asset path. Generate a 1920×1080 brand sheet displaying the primary mark, horizontal lockup, palette, light/dark uses, and icon-scale row.

- [ ] **Step 4: Run complete verification**

Run: `pwsh -File scripts/generate-brand-assets.ps1`

Run: `pwsh -File scripts/validate-brand-assets.ps1`

Run: `git diff --check`

Expected: generator exits 0; validator reports every required file, dimension, alpha, SVG, center-opening, and ICO test PASS; Git reports no whitespace errors.

- [ ] **Step 5: Visually inspect final outputs**

Open `assets/brand/zeechat-brand-sheet.png`, `assets/brand/marketing-contact-sheet.png`, `assets/icons/zeechat-16.png`, `assets/icons/zeechat-32.png`, and `assets/logo/zeechat-logo-horizontal.svg`. Confirm the wordmark gap, open center, small-size clarity, palette, safe margins, and absence of clipping.

- [ ] **Step 6: Commit the completed suite**

```powershell
git add assets scripts/generate-brand-assets.ps1 scripts/validate-brand-assets.ps1
git commit -m "feat: complete ZeeChat brand asset suite"
```

