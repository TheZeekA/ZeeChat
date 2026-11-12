import { afterEach, describe, expect, it } from "vitest";
import { svgToPng, setRasterizer, validateSvg } from "./image";

describe("validateSvg", () => {
  it("strips script and on* attributes", () => {
    const out = validateSvg(
      "<svg xmlns=\"x\" onload=\"evil()\"><script>alert(1)</script><rect onclick='x()' width=\"1\"/></svg>",
    );
    expect(out).not.toMatch(/script|onload|onclick/);
    expect(out).toContain("<rect");
  });
  it("throws on non-svg", () => {
    expect(() => validateSvg("<html></html>")).toThrow(/svg/i);
    expect(() => validateSvg("")).toThrow();
  });
  it("accepts an xml prolog", () => {
    expect(validateSvg('<?xml version="1.0"?>\n<svg></svg>')).toContain("<svg");
  });
});

describe("svgToPng", () => {
  afterEach(() => setRasterizer(null));
  it("uses the injected rasterizer with the cleaned svg and scale", async () => {
    let seen: [string, number] | null = null;
    setRasterizer(async (s, k) => {
      seen = [s, k];
      return new Uint8Array([1, 2]);
    });
    const out = await svgToPng("<svg><script>x</script></svg>", 3);
    expect(Array.from(out)).toEqual([1, 2]);
    expect(seen![1]).toBe(3);
    expect(seen![0]).not.toContain("script");
  });
});
