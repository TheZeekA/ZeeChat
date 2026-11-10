import { describe, expect, it } from "vitest";
import { createKeyDecoder } from "./keys";

describe("key decoder", () => {
  it("decodes single keys", () => {
    const d = createKeyDecoder();
    expect(d.decode("\r")).toEqual([{ kind: "enter" }]);
    expect(d.decode("\n")).toEqual([{ kind: "newline" }]);
    expect(d.decode("\x7f")).toEqual([{ kind: "backspace" }]);
    expect(d.decode("\x1b")).toEqual([{ kind: "escape" }]);
    expect(d.decode("\x03")).toEqual([{ kind: "ctrlc" }]);
    expect(d.decode("\t")).toEqual([{ kind: "tab" }]);
    expect(d.decode("\x1b[5~")).toEqual([{ kind: "pageup" }]);
    expect(d.decode("\x1b[6~")).toEqual([{ kind: "pagedown" }]);
    expect(d.decode("\x1b[A")).toEqual([{ kind: "up" }]);
    expect(d.decode("\x1b[<64;10;5M")).toEqual([{ kind: "wheelup" }]);
    expect(d.decode("\x1b[<65;10;5M")).toEqual([{ kind: "wheeldown" }]);
    expect(d.decode("\x1b[<0;10;5M")).toEqual([]);
  });

  it("splits text followed by Enter in one chunk", () => {
    expect(createKeyDecoder().decode("hi\r")).toEqual([{ kind: "text", text: "hi" }, { kind: "enter", trailing: true }]);
  });

  it("takes text with a line break inside as a paste", () => {
    expect(createKeyDecoder().decode("one\r\ntwo\rthree\r")).toEqual([{ kind: "text", text: "one\ntwo\nthree", paste: true }]);
  });

  it("takes everything between bracketed-paste markers as a paste", () => {
    const d = createKeyDecoder();
    expect(d.decode("\x1b[200~")).toEqual([]);
    expect(d.decode("a\r")).toEqual([]);
    expect(d.decode("b")).toEqual([]);
    expect(d.decode("\x1b[201~")).toEqual([{ kind: "text", text: "a\nb", paste: true }]);
  });

  it("ends a bracketed paste whose end marker never comes", () => {
    const d = createKeyDecoder();
    expect(d.decode("\x1b[200~", 0)).toEqual([]);
    expect(d.decode("abc", 10)).toEqual([]);
    expect(d.decode("\x1b", 2000)).toEqual([{ kind: "text", text: "abc", paste: true }, { kind: "escape" }]);
    expect(d.decode("\x03", 2001)).toEqual([{ kind: "ctrlc" }]);
  });

  it("ends a bracketed paste that grows too large", () => {
    const d = createKeyDecoder();
    d.decode("\x1b[200~", 0);
    expect(d.decode("a".repeat(1_100_000), 1)).toHaveLength(1);
    expect(d.decode("\x03", 2)).toEqual([{ kind: "ctrlc" }]);
  });

  it("handles backspace inside typed text", () => {
    expect(createKeyDecoder().decode("ab\x7fc")).toEqual([
      { kind: "text", text: "ab" },
      { kind: "backspace" },
      { kind: "text", text: "c" },
    ]);
  });
});
