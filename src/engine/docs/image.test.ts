// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { svgToPng, setRasterizer, validateSvg } from "./image";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const wrap = (inner: string) => `<svg ${NS} viewBox="0 0 10 10">${inner}</svg>`;

describe("validateSvg", () => {
  it("keeps legitimate content intact, including text with '='", () => {
    const out = validateSvg(wrap('<text x="1" y="2"> one = 3 </text><rect width="1" fill="#f00"/><g><path d="M0 0L1 1"/></g>'));
    expect(out).toContain("<text");
    expect(out).toContain(" one = 3 ");
    expect(out).toContain("<rect");
    expect(out).toContain('d="M0 0L1 1"');
  });
  it("adds the namespace when missing", () => {
    expect(validateSvg("<svg><rect/></svg>")).toContain("http://www.w3.org/2000/svg");
  });
  it("strips script, including namespace-prefixed script", () => {
    expect(validateSvg(wrap("<script>alert(1)</script><rect/>"))).not.toMatch(/script|alert/);
    const prefixed = `<svg ${NS} xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script><rect/></svg>`;
    expect(validateSvg(prefixed)).not.toMatch(/script|alert/);
  });
  it("strips on* handlers, rejecting or removing unspaced ones", () => {
    expect(validateSvg(wrap('<rect onclick="x()" width="1"/>'))).not.toMatch(/onclick/);
    for (const bad of ['<svg/onload="x()"></svg>', `<svg ${NS}><rect x="1"onclick="x()"/></svg>`]) {
      let out = "";
      try {
        out = validateSvg(bad);
      } catch {
        continue;
      }
      expect(out).not.toMatch(/onload|onclick/);
    }
  });
  it("drops javascript: hrefs", () => {
    const out = validateSvg(
      `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><a href="javascript:alert(1)"><rect/></a><a xlink:href="javascript:alert(1)"/></svg>`,
    );
    expect(out).not.toMatch(/javascript/);
  });
  it("drops animation elements such as <set to=javascript:>", () => {
    const out = validateSvg(wrap('<a href="#x"><set attributeName="href" to="javascript:alert(1)"/></a>'));
    expect(out).not.toMatch(/<set|javascript/);
  });
  it("drops foreignObject and its XHTML", () => {
    const out = validateSvg(wrap('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><iframe src="x"/></div></foreignObject><rect/>'));
    expect(out).not.toMatch(/foreignObject|div|iframe/);
    expect(out).toContain("<rect");
  });
  it("drops external hrefs on image and use, keeps #fragment and data:image", () => {
    const out = validateSvg(
      wrap(
        '<image href="http://evil.test/a.png"/><use href="https://evil.test/a.svg#x"/><image href="file:///c:/x.png"/>' +
          '<use href="#ok"/><image href="data:image/png;base64,AAAA"/>',
      ),
    );
    expect(out).not.toMatch(/evil|file:/);
    expect(out).toContain('href="#ok"');
    expect(out).toContain("data:image/png;base64,AAAA");
  });
  it("neutralises @import and external url() in style elements and attributes", () => {
    const out = validateSvg(
      wrap(
        '<style>@import url(http://evil.test/a.css); .a{fill:url(https://evil.test/p)} .b{fill:url(#g)}</style>' +
          '<rect fill="url(http://evil.test/x)" style="background:url(\'http://evil.test/y\')"/><rect fill="url(#g)"/>',
      ),
    );
    expect(out).not.toMatch(/evil|@import/);
    expect(out).toContain("url(#g)");
  });
  it("throws on non-svg, malformed input and DOCTYPE/entities", () => {
    expect(() => validateSvg("<html></html>")).toThrow(/svg/i);
    expect(() => validateSvg("")).toThrow();
    expect(() => validateSvg("<svg><rect></svg>")).toThrow();
    expect(() => validateSvg('<!DOCTYPE svg [<!ENTITY a "b">]><svg></svg>')).toThrow();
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
    const out = await svgToPng(wrap("<script>x</script>"), 3);
    expect(Array.from(out)).toEqual([1, 2]);
    expect(seen![1]).toBe(3);
    expect(seen![0]).not.toContain("script");
  });
});
