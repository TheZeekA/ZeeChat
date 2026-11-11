import { afterEach, describe, expect, it } from "vitest";
import { plain, type Line } from "./lines";
import { _setHighlighterFactory, codeLines, highlight, highlightReport, highlightSync, onHighlighted } from "./highlight";
import { tick } from "./testkit";
import { entryLines, type Entry } from "./Transcript";

const roleOf = (lines: Line[], text: string) => lines.flat().find((s) => s.text.includes(text))?.role;

afterEach(() => _setHighlighterFactory(undefined));

describe("highlight", () => {
  it("typescript keywords and strings get their roles", async () => {
    const lines = await highlight('const greeting = "hello"; // say hi\nfunction add(a: number) { return a + 42; }', "ts");
    expect(lines.map(plain)).toEqual(['const greeting = "hello"; // say hi', "function add(a: number) { return a + 42; }"]);
    expect(roleOf(lines, "const")).toBe("code_keyword");
    expect(roleOf(lines, "hello")).toBe("code_string");
    expect(roleOf(lines, "say hi")).toBe("code_comment");
    expect(roleOf(lines, "42")).toBe("code_number");
    expect(roleOf(lines, "add")).toBe("code_function");
    expect(roleOf(lines, "return")).toBe("code_keyword");
  });

  it("knows the listed languages by their usual names", async () => {
    for (const [lang, code, word, role] of [
      ["python", "def f():\n    return 1", "def", "code_keyword"],
      ["rust", "fn main() {}", "fn", "code_keyword"],
      ["go", "func main() {}", "func", "code_keyword"],
      ["csharp", "public class A {}", "class", "code_keyword"],
      ["powershell", "$x = 'hi'", "hi", "code_string"],
      ["bash", "echo 'hi'", "hi", "code_string"],
      ["sql", "SELECT 1", "SELECT", "code_keyword"],
      ["json", '{"a": 1}', "1", "code_number"],
      ["yaml", "a: 'x'", "x", "code_string"],
      ["css", "a { color: red; }", "red", "code_keyword"],
    ] as const) {
      expect(roleOf(await highlight(code, lang), word), lang).toBe(role);
    }
  });

  it("unknown language plain", async () => {
    const lines = await highlight("const x = 1\nnext", "brainfork");
    expect(lines.map(plain)).toEqual(["const x = 1", "next"]);
    expect(lines.flat().every((s) => s.role === undefined)).toBe(true);
    expect((await highlight("const x = 1", undefined)).flat().every((s) => s.role === undefined)).toBe(true);
  });

  it("highlighter failure falls back", async () => {
    _setHighlighterFactory(() => Promise.reject(new Error("no engine")));
    const lines = await highlight('const a = "b";', "ts");
    expect(lines.map(plain)).toEqual(['const a = "b";']);
    expect(lines.flat().every((s) => s.role === undefined)).toBe(true);
    _setHighlighterFactory(() => {
      throw new Error("sync throw");
    });
    expect((await highlight("let x", "ts")).map(plain)).toEqual(["let x"]);
  });

  it("control characters are gone before highlighting", async () => {
    const lines = await highlight('const a = "\x1b[31mred\x07";', "ts");
    expect(lines.map(plain).join("")).toBe('const a = "[31mred";');
  });

  it("the build check report names roles per language", async () => {
    const report = await highlightReport();
    expect(report).toContain("ts: code_keyword:const");
    expect(report).toContain("code_comment:// answer");
    expect(report).toMatch(/sql: code_keyword:SELECT/);
  });

  it("the sync path is plain first, then highlighted once ready", async () => {
    const code = "let first = 1;";
    expect(highlightSync(code, "ts")).toBeUndefined();
    for (let i = 0; i < 100 && !highlightSync(code, "ts"); i++) await tick(20);
    const lines = highlightSync(code, "ts")!;
    expect(roleOf(lines, "let")).toBe("code_keyword");
  });

  it("the transcript draws a code block plain, then again highlighted when it arrives", async () => {
    const text = "Here:\n\n```ts\nconst later = 2;\n```";
    const entry: Entry = { kind: "assistant", id: "a1", msg: { id: "m", conversationId: "c", role: "assistant", createdAt: 0, parts: [{ type: "text", text }] } };
    const first = entryLines(entry, 60);
    expect(first.flat().find((s) => s.text.includes("const"))?.role).toBe("assistant");
    let woke = 0;
    const off = onHighlighted(() => woke++);
    for (let i = 0; i < 100 && !woke; i++) await tick(20);
    off();
    const again = entryLines(entry, 60);
    expect(again).not.toBe(first);
    expect(again.flat().find((s) => s.text === "const")?.role).toBe("code_keyword");
    // Highlighted lines are cached as usual.
    expect(entryLines(entry, 60)).toBe(again);
  });

  it("a block still streaming in keeps the highlighting of its finished lines", async () => {
    await highlight("const a = 1;\nconst b", "ts");
    const { lines, pending } = codeLines("const a = 1;\nconst b = 2;\nlet", "ts");
    expect(pending).toBe(true);
    expect(lines[0].find((s) => s.text === "const")?.role).toBe("code_keyword");
    expect(lines.slice(1).flat().every((s) => s.role === undefined)).toBe(true);
    expect(lines.map(plain)).toEqual(["const a = 1;", "const b = 2;", "let"]);
  });
});
