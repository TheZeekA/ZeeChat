import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME } from "../theme/builtin";
import { themeColors } from "../theme/context";
import { Diff, diffLines } from "./Diff";

const DIFF = [
  "===================================================================",
  "--- src/a.ts",
  "+++ src/a.ts",
  "@@ -1,3 +1,3 @@",
  " keep",
  "-gone",
  "+added",
  "",
].join("\n");

describe("Diff", () => {
  it("colours added lines green and removed lines red", () => {
    const lines = diffLines(DIFF);
    const find = (t: string) => lines.find((l) => l.map((s) => s.text).join("") === t);
    // Segments name theme roles; scarlet (the default) draws them as round 1 did.
    const scarlet = themeColors(DEFAULT_THEME, "16m", "dark");
    expect(find("+added")?.[0].role).toBe("diff_add");
    expect(find("-gone")?.[0].role).toBe("diff_remove");
    expect(find(" keep")?.[0].role).toBeUndefined();
    expect(scarlet("diff_add")).toBe("green");
    expect(scarlet("diff_remove")).toBe("red");
    expect(scarlet(find("@@ -1,3 +1,3 @@")![0].role!)).toBe("cyan");
  });

  it("drops the file headers and renders the hunks", () => {
    const frame = render(<Diff diff={DIFF} />).lastFrame() ?? "";
    expect(frame).not.toContain("+++");
    expect(frame).not.toContain("=====");
    expect(frame).toContain("@@ -1,3 +1,3 @@");
    expect(frame).toContain("+added");
    expect(frame).toContain("-gone");
  });
});
