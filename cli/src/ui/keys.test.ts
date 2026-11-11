import { describe, expect, it } from "vitest";
import { createHeldEnterFilter, createKeyDecoder } from "./keys";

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
    expect(d.decode("\x1b[<0;10;5M")).toEqual([{ kind: "click", x: 10, y: 5 }]);
    expect(d.decode("\x1b[<0;10;5m")).toEqual([]);
    expect(d.decode("\x1b[<32;10;5M")).toEqual([]);
    expect(d.decode("\x1b[<2;10;5M")).toEqual([]);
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

  it("drops a terminal's OSC reply (a late OSC 11 answer) instead of typing it", () => {
    const d = createKeyDecoder();
    // As Ink splits "ESC ] 11;rgb:… ESC \": "ESC ]", the text, then "ESC \".
    expect(d.decode("\x1b]", 0)).toEqual([]);
    expect(d.decode("11;rgb:0c0c/0c0c/0c0c", 1)).toEqual([]);
    expect(d.decode("\x1b\\", 2)).toEqual([]);
    expect(d.decode("a", 3)).toEqual([{ kind: "text", text: "a" }]);
    // Ended by BEL, with a key after it in the same event.
    expect(d.decode("\x1b]", 4)).toEqual([]);
    expect(d.decode("11;rgb:ffff/ffff/ffff\x07b", 5)).toEqual([{ kind: "text", text: "b" }]);
    // Split across events.
    expect(d.decode("\x1b]", 6)).toEqual([]);
    expect(d.decode("11;rgb:ff", 7)).toEqual([]);
    expect(d.decode("ff/ffff/ffff", 8)).toEqual([]);
    expect(d.decode("\x1b\\", 9)).toEqual([]);
    // Alt+] then typing is not a reply: Alt+] decodes as it always did and the typing is kept.
    const before = createKeyDecoder();
    expect(d.decode("\x1b]", 10)).toEqual([]);
    expect(d.decode("hey", 11)).toEqual([...before.decode("\x1b]", 10), { kind: "text", text: "hey" }]);
    expect(d.decode("\x1b]", 12)).toEqual([]);
    expect(d.decode("\r", 13)).toEqual([{ kind: "enter" }]);
    expect(d.decode("\x1b]", 14)).toEqual([]);
    expect(d.decode("\x1b", 15)).toEqual([{ kind: "escape" }]);
    // One that never ends gives the keys back after a moment.
    expect(d.decode("\x1b]", 20)).toEqual([]);
    expect(d.decode("11;rgb:0", 21)).toEqual([]);
    expect(d.decode("\x03", 2000)).toEqual([{ kind: "ctrlc" }]);
  });

  it("handles backspace inside typed text", () => {
    expect(createKeyDecoder().decode("ab\x7fc")).toEqual([
      { kind: "text", text: "ab" },
      { kind: "backspace" },
      { kind: "text", text: "c" },
    ]);
  });
});

describe("held Enter filter", () => {
  it("ignores the auto-repeat of an Enter held since before it started", () => {
    const held = createHeldEnterFilter(1000);
    expect(held(1040)).toBe(true);
    expect(held(1073)).toBe(true);
    expect(held(1106)).toBe(true);
  });

  it("takes an Enter once the held key was let go", () => {
    const held = createHeldEnterFilter(1000);
    expect(held(1040)).toBe(true);
    expect(held(1300)).toBe(false);
    // A quick second press after that is deliberate too: the chain began after it started.
    expect(held(1350)).toBe(false);
  });

  it("starts a held chain on an Enter marked as one", () => {
    const held = createHeldEnterFilter(-Infinity);
    expect(held(1000, true)).toBe(true);
    expect(held(1033)).toBe(true);
    expect(held(1066)).toBe(true);
    expect(held(1300)).toBe(false);
  });

  it("takes the first Enter when the last one before it is long past, or never was", () => {
    expect(createHeldEnterFilter(1000)(1100)).toBe(false);
    expect(createHeldEnterFilter(-Infinity)(5)).toBe(false);
  });
});
