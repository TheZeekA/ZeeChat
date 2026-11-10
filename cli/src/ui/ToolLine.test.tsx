import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { ToolCall } from "./ToolLine";
import { ToolLine, toolSummary } from "./ToolLine";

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
});
