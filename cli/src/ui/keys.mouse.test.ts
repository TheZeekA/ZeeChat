import { describe, expect, it } from "vitest";
import { createKeyDecoder } from "./keys";

const CLICK = [{ kind: "click", x: 10, y: 5 }];

describe("mouse reports", () => {
  it("only a plain left press is a click", () => {
    const d = createKeyDecoder();
    // Shift (4), Alt (8), Ctrl (16), and combinations: no click.
    for (const b of [4, 8, 16, 12, 20, 28]) expect(d.decode(`\x1b[<${b};10;5M`)).toEqual([]);
    expect(d.decode("\x1b[<0;10;5M")).toEqual(CLICK);
    // The wheel still ignores the modifier bits.
    expect(d.decode("\x1b[<68;10;5M")).toEqual([{ kind: "wheelup" }]);
    expect(d.decode("\x1b[<81;10;5M")).toEqual([{ kind: "wheeldown" }]);
  });

  it("joins a report split after its prefix, at any point", () => {
    const report = "\x1b[<0;10;5M";
    for (let cut = 3; cut < report.length; cut++) {
      const d = createKeyDecoder();
      expect(d.decode(report.slice(0, cut), 0)).toEqual([]);
      expect(d.decode(report.slice(cut), 5)).toEqual(CLICK);
    }
  });

  it("joins a report split in three, and a split wheel report", () => {
    const d = createKeyDecoder();
    expect(d.decode("\x1b[<", 0)).toEqual([]);
    expect(d.decode("0;10", 1)).toEqual([]);
    expect(d.decode(";5M", 2)).toEqual(CLICK);
    expect(d.decode("\x1b[<6", 100)).toEqual([]);
    expect(d.decode("4;1;1M", 101)).toEqual([{ kind: "wheelup" }]);
  });

  it("joins a report split right after the ESC, without typing the rest", () => {
    const d = createKeyDecoder();
    d.decode("\x1b", 0);
    expect(d.decode("[<0;10;5M", 3)).toEqual(CLICK);
    const e = createKeyDecoder();
    e.decode("\x1b", 0);
    expect(e.decode("[<0;10", 3)).toEqual([]);
    expect(e.decode(";5M", 4)).toEqual(CLICK);
  });

  it("a real lone Escape still stops, and what follows later is typed", () => {
    const d = createKeyDecoder();
    expect(d.decode("\x1b", 0)).toEqual([{ kind: "escape" }]);
    expect(d.decode("[<0;10;5M", 500)).toEqual([{ kind: "text", text: "[<0;10;5M" }]);
  });

  it("drops a fragment that never completes, then reads keys normally", () => {
    const d = createKeyDecoder();
    expect(d.decode("\x1b[<0;10", 0)).toEqual([]);
    expect(d.decode("hello", 500)).toEqual([{ kind: "text", text: "hello" }]);
    expect(d.decode("\x1b[<0;10", 1000)).toEqual([]);
    expect(d.decode("x", 1010)).toEqual([{ kind: "text", text: "x" }]);
  });
});
