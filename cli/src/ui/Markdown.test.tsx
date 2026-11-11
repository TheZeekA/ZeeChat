import { describe, expect, it } from "vitest";
import { clean, plain, wrapLine, seg } from "./lines";
import { DEFAULT_THEME } from "../theme/builtin";
import { themeColors } from "../theme/context";
import { markdownLines } from "./Markdown";

describe("markdownLines", () => {
  it("renders bold, lists and fenced code", () => {
    const lines = markdownLines("Added **GET /health**.\n\n- one\n- `two`\n\n```ts\nconst a = 1;\n```\n");
    expect(lines.map(plain)).toEqual(["Added GET /health.", "", "• one", "• two", "", "  const a = 1;"]);
    expect(lines[0].find((s) => s.text === "GET /health")?.bold).toBe(true);
    // Code in the code_string role, which scarlet (the default) draws cyan as round 1 did.
    expect(lines[3].find((s) => s.text === "two")?.role).toBe("code_string");
    expect(lines[5][0].role).toBe("code_string");
    expect(themeColors(DEFAULT_THEME, "16m", "dark")("code_string")).toBe("cyan");
  });
});

describe("clean", () => {
  it("drops C0 and C1 control characters", () => {
    expect(clean("a\x1b[31mb\u009b31mc\u0085d\te")).toBe("a[31mb31mcd  e");
  });
});

describe("wrapLine", () => {
  it("breaks at spaces and keeps styles", () => {
    const rows = wrapLine([seg("hello "), seg("big world", { bold: true })], 8);
    expect(rows.map(plain)).toEqual(["hello", "big", "world"]);
    expect(rows[2][0].bold).toBe(true);
  });

  it("breaks a long word", () => {
    expect(wrapLine([seg("abcdefghij")], 4).map(plain)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("counts wide characters as two columns", () => {
    expect(wrapLine([seg("日本語です")], 4).map(plain)).toEqual(["日本", "語で", "す"]);
  });
});
