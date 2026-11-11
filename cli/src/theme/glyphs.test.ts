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

  it("ascii in any conhost unless tui.ascii says otherwise (unset = automatic)", () => {
    expect(wantAsciiGlyphs(true, { WT_SESSION: "x" }, "win32")).toBe(true);
    expect(wantAsciiGlyphs(false, {}, "win32")).toBe(false);
    expect(wantAsciiGlyphs(undefined, {}, "win32")).toBe(true);
    expect(wantAsciiGlyphs(undefined, { WT_SESSION: "x" }, "win32")).toBe(false);
    expect(wantAsciiGlyphs(undefined, { TERM_PROGRAM: "vscode" }, "win32")).toBe(false);
    expect(wantAsciiGlyphs(undefined, {}, "linux")).toBe(false);
  });
});
