import { describe, expect, it } from "vitest";
import { clipboardText, copiedBlockNotice, planCopy } from "./copy";

const REPLY = "Intro\n\n```typescript\nconst a = 1;\n\tconst b = 2;\n```\n\nThen\n\n```\nls -la\n```\n";

describe("copy plans", () => {
  it("/copy takes the last code block, exactly as written", () => {
    expect(planCopy("", [REPLY])).toEqual({ ok: true, text: "ls -la", notice: "Copied 1 line." });
  });
  it("/copy N takes the Nth block with its language and tabs", () => {
    expect(planCopy("1", [REPLY])).toEqual({ ok: true, text: "const a = 1;\n\tconst b = 2;", notice: "Copied 2 lines (typescript)." });
  });
  it("/copy all takes the whole reply", () => {
    expect(planCopy("all", [REPLY])).toMatchObject({ ok: true, text: REPLY });
    expect(planCopy("ALL", ["one line"])).toEqual({ ok: true, text: "one line", notice: "Copied the whole reply (1 line)." });
  });
  it("says what is missing", () => {
    expect(planCopy("", [])).toMatchObject({ ok: false, notice: "Nothing to copy yet." });
    expect(planCopy("all", ["  "])).toMatchObject({ ok: false, notice: "Nothing to copy yet." });
    expect(planCopy("", ["no code here"])).toMatchObject({ ok: false, notice: "No code in the last reply." });
    expect(planCopy("3", ["no code here"])).toMatchObject({ ok: false, notice: "No code in the last reply." });
    expect(planCopy("3", [REPLY])).toMatchObject({ ok: false, notice: "There's no code block 3 (the last reply has 2)." });
    expect(planCopy("0", [REPLY])).toMatchObject({ ok: false, notice: "There's no code block 0 (the last reply has 2)." });
    expect(planCopy("x", [REPLY])).toMatchObject({ ok: false, tone: "warn" });
  });
  it("counts lines in the notice and converts line breaks for the clipboard", () => {
    expect(copiedBlockNotice({ code: "a\nb\nc", lang: "sh" })).toBe("Copied 3 lines (sh).");
    expect(clipboardText("a\nb\r\nc")).toBe("a\r\nb\r\nc");
  });
});

describe("copy plans over a turn", () => {
  const first = "Step one:\n\n```sh\nnpm i\n```";
  const second = "Then:\n\n```ts\nrun();\n```\n\nand\n\n```\nlast\n```";
  it("counts blocks across the whole turn, in order", () => {
    expect(planCopy("", [first, "", second])).toMatchObject({ ok: true, text: "last" });
    expect(planCopy("1", [first, second])).toMatchObject({ ok: true, text: "npm i", notice: "Copied 1 line (sh)." });
    expect(planCopy("2", [first, second])).toMatchObject({ ok: true, text: "run();" });
    expect(planCopy("4", [first, second])).toMatchObject({ ok: false, notice: "There's no code block 4 (the last reply has 3)." });
    expect(planCopy("all", [first, second])).toMatchObject({ ok: true, text: `${first}\n\n${second}` });
  });
  it("an unclosed fence in one message doesn't swallow the next", () => {
    expect(planCopy("2", ["```js\na", "```sh\nb\n```"])).toMatchObject({ ok: true, text: "b" });
  });
  it("an empty block", () => {
    expect(planCopy("", ["```\n```"])).toMatchObject({ ok: true, text: "", notice: "Copied an empty block." });
    expect(copiedBlockNotice({ code: "" , lang: "ts" })).toBe("Copied an empty block.");
  });
});
