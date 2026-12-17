import { afterEach, describe, expect, it } from "vitest";
import { plain, type Line } from "./lines";
import { _setHighlighterFactory, _stats, codeLines, grammarFor, highlight, highlightReport, highlightSync, langForPath, onHighlightFailure, onHighlighted } from "./highlight";
import { tick } from "./testkit";
import { entryLines, type Entry } from "./Transcript";

const roleOf = (lines: Line[], text: string) => lines.flat().find((s) => s.text.includes(text))?.role;

afterEach(() => _setHighlighterFactory(undefined));

describe("highlight", () => {
  it("typescript keywords and strings get their roles", async () => {
    // Warm common grammar rules before asserting colors; production timing budgets stay intact.
    await highlight('const warm = "up"; // warm\nfunction f(a: number) { return a + 1; }', "ts");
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

  it("crafted blocks can't freeze the screen", async () => {
    await highlight("const a = 1;", "ts");
    await highlight("$a = 1", "powershell");
    const block = (unit: string, lineLen: number) => {
      const line = unit.repeat(Math.ceil(lineLen / unit.length)).slice(0, lineLen);
      return Array.from({ length: Math.floor(19_900 / (lineLen + 1)) }, () => line).join("\n");
    };
    // Each took 11-25 s at 98 KB before the time limits.
    for (const [lang, code] of [
      ["ts", block("(", 400)],
      ["powershell", block("${", 399)],
      ["ts", block("<a ", 400)],
      ["ts", block("<a a a ", 398)],
    ] as const) {
      let worst = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
      }, 1);
      const t = performance.now();
      const lines = await highlight(code, lang);
      const wall = performance.now() - t;
      clearInterval(timer);
      worst = Math.max(worst, performance.now() - last);
      expect(wall, lang).toBeLessThan(500);
      // The screen gets the event loop back well before a key press would feel lost.
      expect(worst, lang).toBeLessThan(250);
      expect(lines.map(plain).join("\n")).toBe(code);
    }
  });

  it("blocks over 20 KB or 500 lines stay plain", async () => {
    for (const code of ["const x = 1;\n".repeat(501).trimEnd(), "// " + "x".repeat(20_001)]) {
      const lines = await highlight(code, "ts");
      expect(lines.flat().every((s) => s.role === undefined)).toBe(true);
      expect(lines.map(plain).join("\n")).toBe(code);
      expect(codeLines(code, "ts").pending).toBe(false);
    }
  });

  it("a failed highlight is kept as plain lines, not retried", async () => {
    _setHighlighterFactory(() => Promise.reject(new Error("no engine")));
    expect(highlightSync("let y = 1;", "ts")).toBeUndefined();
    for (let i = 0; i < 50 && !highlightSync("let y = 1;", "ts"); i++) await tick(10);
    const runs = _stats().runs;
    expect(highlightSync("let y = 1;", "ts")!.map(plain)).toEqual(["let y = 1;"]);
    await tick(30);
    expect(_stats().runs).toBe(runs);
  });

  it("a block streaming in is highlighted at most every 250 ms and not kept with finished blocks", async () => {
    await highlight("let warm = 1;", "ts");
    _setHighlighterFactory(undefined);
    const full = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const start = performance.now();
    let pending = true;
    // A new piece every 10 ms for 400 ms.
    for (let n = 1; n <= 40; n++) {
      pending = codeLines(full.slice(0, Math.ceil((full.length * n) / 40)), "ts", true).pending;
      await tick(10);
    }
    const elapsed = performance.now() - start;
    expect(_stats().runs).toBeLessThanOrEqual(Math.ceil(elapsed / 250) + 1);
    expect(_stats().cache).toBe(0);
    expect(_stats().stream).toBeLessThanOrEqual(8);
    // Once the closing fence arrives it is a finished block.
    for (let i = 0; i < 100 && pending; i++) {
      pending = codeLines(full, "ts", false).pending;
      if (pending) await tick(20);
    }
    expect(pending).toBe(false);
    expect(_stats().cache).toBe(1);
    expect(codeLines(full, "ts", false).lines[0].find((s) => s.text === "const")?.role).toBe("code_keyword");
  });

  it("an unclosed block that stops growing ends up highlighted, and stays put", async () => {
    const code = "let open = 1;";
    expect(codeLines(code, "ts", true).pending).toBe(true);
    for (let i = 0; i < 50 && codeLines(code, "ts", true).pending; i++) await tick(20);
    const runs = _stats().runs;
    const r = codeLines(code, "ts", true);
    expect(r.pending).toBe(false);
    expect(r.lines[0].find((s) => s.text === "let")?.role).toBe("code_keyword");
    await tick(300);
    expect(codeLines(code, "ts", true).pending).toBe(false);
    expect(_stats().runs).toBe(runs);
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

describe("langForPath", () => {
  it("maps file extensions to fence labels", () => {
    for (const [file, lang] of [
      ["src/a.ts", "ts"],
      ["a.tsx", "tsx"],
      ["x.mjs", "mjs"],
      ["C:\\w\\Tool.PY", "py"],
      ["a.yaml", "yaml"],
      ["run.ps1", "ps1"],
      ["m.psm1", "ps1"],
      ["x.bash", "bash"],
      ["page.htm", "htm"],
      ["README.md", "md"],
      ["Program.cs", "cs"],
    ] as const) {
      expect(langForPath(file), file).toBe(lang);
      expect(grammarFor(langForPath(file)), file).toBeDefined();
    }
    expect(langForPath("Makefile")).toBeUndefined();
    expect(langForPath("a.xyz")).toBeUndefined();
    expect(langForPath("dir.ts/readme")).toBeUndefined();
    expect(langForPath(undefined)).toBeUndefined();
  });
});

describe("highlight failure notice", () => {
  it("is told once, with the reason, even to a listener that comes later", async () => {
    _setHighlighterFactory(() => Promise.reject(new Error("no engine")));
    await highlight("let a", "ts");
    await highlight("let b", "ts");
    const seen: string[] = [];
    onHighlightFailure((r) => seen.push(r));
    expect(seen).toEqual(["no engine"]);
    await highlight("let c", "ts");
    expect(seen).toHaveLength(1);
    onHighlightFailure(undefined);
  });
});
