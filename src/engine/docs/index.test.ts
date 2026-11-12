// @vitest-environment node
import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { formatOf, render } from "./index";
import { setRasterizer } from "./image";
import { stubDom } from "./test-dom";

describe("formatOf", () => {
  it("lets format override the name", () => {
    expect(formatOf("report.docx", "pdf")).toEqual({ format: "pdf", ext: "pdf" });
  });
  it("treats text extensions as text", () => {
    expect(formatOf("data.csv")).toEqual({ format: "text", ext: "csv" });
    expect(formatOf("a.PY")).toEqual({ format: "text", ext: "py" });
  });
  it("maps binary extensions", () => {
    expect(formatOf("a.xlsx").format).toBe("xlsx");
    expect(formatOf("a.png").format).toBe("png");
  });
  it("accepts format with a dot or case", () => {
    expect(formatOf("x", ".PDF")).toEqual({ format: "pdf", ext: "pdf" });
    expect(formatOf("x", "csv")).toEqual({ format: "text", ext: "csv" });
  });
  it("throws on unknown extension or format", () => {
    expect(() => formatOf("x.exe")).toThrow();
    expect(() => formatOf("x", "exe")).toThrow();
  });
  it("defaults to markdown text with no extension", () => {
    expect(formatOf("notes")).toEqual({ format: "text", ext: "md" });
  });
});

describe("render", () => {
  it("text returns utf-8 bytes without source", async () => {
    const r = await render("text", { title: "t", content: "Māori" });
    expect(new TextDecoder().decode(r.bytes)).toBe("Māori");
    expect(r.source).toBeUndefined();
  });
  it("docx and pdf carry markdown source", async () => {
    const d = await render("docx", { title: "t", content: "# hi" });
    expect(d.source).toBe("# hi");
    expect(Object.keys(unzipSync(d.bytes))).toContain("word/document.xml");
    const p = await render("pdf", { title: "t", content: "# hi" });
    expect(p.source).toBe("# hi");
    expect(new TextDecoder().decode(p.bytes.slice(0, 4))).toBe("%PDF");
  });
  it("xlsx and pptx carry JSON source", async () => {
    const sheets = [{ name: "S", rows: [["a"]] }];
    expect((await render("xlsx", { title: "t", sheets })).source).toBe(JSON.stringify(sheets));
    const deck = { title: "d", slides: [{ layout: "title" as const, title: "x" }] };
    expect((await render("pptx", { title: "t", deck })).source).toBe(JSON.stringify(deck));
  });
  it("svg and png carry the cleaned svg", async () => {
    const svg = "<svg><script>x</script><rect/></svg>";
    stubDom();
    const s = await render("svg", { title: "t", content: svg });
    expect(s.source).not.toContain("script");
    expect(new TextDecoder().decode(s.bytes)).toBe(s.source);
    setRasterizer(async () => new Uint8Array([9]));
    const p = await render("png", { title: "t", content: svg });
    expect(Array.from(p.bytes)).toEqual([9]);
    expect(p.source).toBe(s.source);
    setRasterizer(null);
  });
  it("throws clear errors for missing parts", async () => {
    await expect(render("xlsx", { title: "t" })).rejects.toThrow("xlsx needs sheets");
    await expect(render("pptx", { title: "t" })).rejects.toThrow("pptx needs deck");
    await expect(render("pdf", { title: "t" })).rejects.toThrow("pdf needs content");
    await expect(render("svg", { title: "t" })).rejects.toThrow("svg needs content");
  });
  it("strips XML-invalid control characters from docx, xlsx and pptx text", async () => {
    const bad = (xml: string) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml);
    const text = (bytes: Uint8Array) =>
      Object.entries(unzipSync(bytes))
        .filter(([n]) => n.endsWith(".xml"))
        .map(([, b]) => new TextDecoder().decode(b))
        .join("");
    const d = await render("docx", { title: "t\u0001", content: "# hi\u0002 there\u000B" });
    expect(bad(text(d.bytes))).toBe(false);
    expect(text(d.bytes)).toContain("hi there");
    const x = await render("xlsx", { title: "t", sheets: [{ name: "S\u0003", rows: [["a\u0007b", 1]] }] });
    expect(bad(text(x.bytes))).toBe(false);
    expect(text(x.bytes)).toContain("ab");
    const p = await render("pptx", { title: "t", deck: { title: "d\u0010", slides: [{ layout: "bullets", title: "x\u001F", bullets: ["b\u0001"] }] } });
    expect(bad(text(p.bytes))).toBe(false);
    expect(p.source).toBe(JSON.stringify({ title: "d", slides: [{ layout: "bullets", title: "x", bullets: ["b"] }] }));
  });
});
