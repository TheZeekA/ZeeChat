import { describe, expect, it } from "vitest";
import { glyphs, GLYPHS, wantAsciiGlyphs } from "./glyphs";

describe("glyphs", () => {
  it("ascii glyph set", () => {
    const f = glyphs(false);
    const a = glyphs(true);
    expect([f.brand, f.bullet, f.ok, f.fail, f.denied, f.collapsed, f.prompt, f.attachment].join(" ")).toBe("◆ ● ✓ ✗ ⊘ ▸ ❯ 📎");
    expect([a.brand, a.bullet, a.ok, a.fail, a.denied, a.collapsed, a.prompt, a.attachment].join(" ")).toBe("* * + x - > > +");
    expect([f.rule, f.minus, f.ellipsis, f.item]).toEqual(["─", "−", "…", "•"]);
    expect([a.rule, a.minus, a.ellipsis, a.item]).toEqual(["-", "-", "...", "*"]);
    for (const v of Object.values(a)) expect(v).toMatch(/^[\x20-\x7e]+$/);
    expect(Object.keys(a).sort()).toEqual(Object.keys(f).sort());
    expect(GLYPHS.fancy).toBe(f);
    expect(GLYPHS.ascii).toBe(a);
  });

  it("ascii when tui.ascii, or legacy conhost (no WT_SESSION, before Windows 10 1809)", () => {
    expect(wantAsciiGlyphs(true, {}, "win32", "10.0.22631")).toBe(true);
    expect(wantAsciiGlyphs(false, {}, "win32", "10.0.14393")).toBe(false);
    expect(wantAsciiGlyphs(undefined, {}, "win32", "10.0.14393")).toBe(true);
    expect(wantAsciiGlyphs(undefined, { WT_SESSION: "x" }, "win32", "10.0.14393")).toBe(false);
    expect(wantAsciiGlyphs(undefined, {}, "win32", "10.0.17763")).toBe(false);
    expect(wantAsciiGlyphs(undefined, {}, "linux", "6.1.0")).toBe(false);
  });
});
