import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { ToolCall } from "./ToolLine";
import { ToolLine, canExpand, toolLines, toolSummary } from "./ToolLine";
import { plain, textWidth } from "./lines";
import { SPINNER_FRAMES } from "./Spinner";
import { highlight } from "./highlight";
import { GLYPHS } from "./theme";

const call = (name: string, args: Record<string, unknown>, result?: string, status: ToolCall["status"] = "done"): ToolCall => ({
  type: "tool_call",
  id: "c1",
  name,
  args,
  status,
  ...(result !== undefined ? { result } : {}),
});

describe("ToolLine", () => {
  it("renders an edit as one line with its change counts", () => {
    const { lastFrame } = render(
      <ToolLine call={call("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, "Edited src/a.ts: +3 −1 lines")} />,
    );
    expect(lastFrame()).toMatch(/● edit\s+src\/a\.ts\s+\+3 −1/);
  });

  it("summarises the other tools", () => {
    expect(toolSummary(call("read", { path: "src/server.ts" }, "1\ta\n2\tb\n3\tc"))).toMatchObject({ target: "src/server.ts", result: "3 lines" });
    expect(toolSummary(call("read", { path: "x" }, "5\ta\n\n(showing lines 5–5 of 142)"))).toMatchObject({ result: "1 of 142 lines" });
    expect(toolSummary(call("grep", { pattern: "router\.", path: "src" }, "a.ts:1: x\nb.ts:2: y"))).toMatchObject({
      target: '"router\." in src',
      result: "2 matches",
    });
    expect(toolSummary(call("grep", { pattern: "x" }, "No matches found."))).toMatchObject({ result: "0 matches" });
    expect(toolSummary(call("shell", { command: "npm test" }, "Exit code: 0\nok"))).toMatchObject({ target: "npm test", result: "exit 0" });
    expect(toolSummary(call("shell", { command: "npm test" }, "Exit code: 1\nfail"))).toMatchObject({ result: "exit 1", tone: "error" });
    expect(toolSummary(call("write", { path: "n.ts", content: "a\nb" }, "Created n.ts (2 lines)"))).toMatchObject({ result: "+2 new" });
    expect(toolSummary(call("edit", { path: "a" }, "The user declined this action."))).toMatchObject({ result: "declined" });
    expect(toolSummary(call("edit", { path: "a" }, "Error: old_string not found", "error"))).toMatchObject({ result: "old_string not found", tone: "error" });
    expect(toolSummary(call("read", { path: "a" }, undefined, "running"))).toMatchObject({ result: "…" });
  });

  it("expands an edit to its diff", () => {
    const c = call("edit", { path: "src/a.ts", old_string: "old line\n", new_string: "new line\n" }, "Edited src/a.ts: +1 −1 lines");
    const collapsed = render(<ToolLine call={c} />).lastFrame() ?? "";
    expect(collapsed).not.toContain("new line");
    const open = render(<ToolLine call={c} expanded />).lastFrame() ?? "";
    expect(open).toContain("-old line");
    expect(open).toContain("+new line");
  });

  it("tool line icons per state", () => {
    const line = (c: ToolCall) => plain(toolLines(c, false, 80)[0]);
    expect(line(call("read", { path: "src/server.ts" }, "1\ta\n2\tb"))).toMatch(/^● read {3}src\/server\.ts +2 lines$/);
    expect(line(call("read", { path: "a" }, "Error: no such file", "error"))).toMatch(/^✗ read /);
    expect(line(call("edit", { path: "a" }, "The user declined this action."))).toMatch(/^⊘ edit .*declined$/);
    const spinning = line(call("read", { path: "a" }, undefined, "running"));
    expect(SPINNER_FRAMES.fancy).toContain(spinning[0]);
    expect(spinning).toMatch(/^. read /);
    // right-aligned: the result ends the line at the full width
    for (const c of [call("read", { path: "src/server.ts" }, "1\ta"), call("grep", { pattern: "x".repeat(200) }, "No matches found.")]) {
      expect(textWidth(line(c))).toBe(80);
    }
    expect(plain(toolLines(call("read", { path: "a" }, "x", "error"), false, 80, GLYPHS.ascii)[0])).toMatch(/^x read /);
  });

  it("error and result text is cleaned and cut to fit narrow screens", () => {
    const long = `Error: ${"\x1b[31mbad thing happened ".repeat(10)}`;
    for (const width of [24, 40, 80]) {
      const mcp = call("mcp__github_server__create_pull_request", { title: "x" }, long, "error");
      const line = plain(toolLines(mcp, false, width)[0]);
      expect(textWidth(line)).toBe(width);
      expect(line).not.toContain("\x1b");
      expect(line).toMatch(/^✗ /);
      expect(line).toMatch(/…$/);
    }
  });

  it("shell elapsed time", () => {
    const running = call("shell", { command: "npm test" }, undefined, "running");
    expect(plain(toolLines(running, false, 80, GLYPHS.fancy, { elapsed: 7 })[0])).toMatch(/shell  npm test +7s$/);
    const done = call("shell", { command: "npm test" }, "Exit code: 0\nok");
    expect(plain(toolLines(done, false, 80, GLYPHS.fancy, { elapsed: 6 })[0])).toMatch(/npm test +exit 0 · 6s$/);
    expect(plain(toolLines(done, false, 80)[0])).toMatch(/exit 0$/);
  });

  it("marks the focused block and which blocks expand", () => {
    const c = call("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, "Edited src/a.ts: +1 −1 lines");
    expect(canExpand(c)).toBe(true);
    expect(canExpand(call("read", { path: "a" }, "1\ta"))).toBe(false);
    expect(toolLines(c, false, 80, GLYPHS.fancy, { focused: true })[0].some((s) => s.inverse)).toBe(true);
    expect(toolLines(c, false, 80)[0].some((s) => s.inverse)).toBe(false);
  });
});

describe("ToolLine code colours", () => {
  it("an expanded edit's diff is coloured by the file's language, and says when that is still coming", async () => {
    const c = call("edit", { path: "src/a.ts", old_string: "let a = 1;", new_string: "const a = 2;" }, "Edited src/a.ts: +1 −1 lines");
    // The first block of a grammar pays for compiling it; warm it so this checks the colours, not that.
    await highlight("let warm = 1;", "ts");
    let lines = toolLines(c, true, 100, GLYPHS.fancy, { pending: { value: false } });
    for (let i = 0; i < 100; i++) {
      const pending = { value: false };
      lines = toolLines(c, true, 100, GLYPHS.fancy, { pending });
      if (!pending.value) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(lines.flat().some((s) => s.role === "code_keyword" && s.text.includes("const"))).toBe(true);
    // A file with no known language stays as it was.
    const other = toolLines(call("edit", { path: "notes.xyz", old_string: "let a", new_string: "const a" }), true, 100);
    expect(other.flat().some((s) => s.role === "code_keyword")).toBe(false);
  });
});
