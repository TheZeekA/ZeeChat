import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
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
    expect(find("+added")?.[0].color).toBe("green");
    expect(find("-gone")?.[0].color).toBe("red");
    expect(find(" keep")?.[0].color).toBeUndefined();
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
