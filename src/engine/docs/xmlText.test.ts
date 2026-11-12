import { describe, expect, it } from "vitest";
import { stripXmlInvalid, stripXmlInvalidDeep } from "./xmlText";

describe("stripXmlInvalid", () => {
  it("drops C0 controls but keeps tab, newline, carriage return and other text", () => {
    expect(stripXmlInvalid("a\u0000b\u0001c\u0008d\u000Be\u000Cf\u001Fg￿")).toBe("abcdefg");
    expect(stripXmlInvalid("x\ty\nz\r\nMāori 報告 \u007F")).toBe("x\ty\nz\r\nMāori 報告 \u007F");
  });
  it("cleans every string in nested arrays and objects, leaving other values alone", () => {
    const v = { title: "t\u0007", rows: [["a\u0001", 1, true, null]], deep: { s: ["\u0002ok"] } };
    expect(stripXmlInvalidDeep(v)).toEqual({ title: "t", rows: [["a", 1, true, null]], deep: { s: ["ok"] } });
  });
});
