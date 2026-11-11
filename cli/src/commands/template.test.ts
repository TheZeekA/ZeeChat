import { describe, expect, it, vi } from "vitest";
import { expandTemplate, splitArgs } from "./template";

const deps = (over: Partial<Parameters<typeof expandTemplate>[2]> = {}) => ({
  folder: "C:\\p",
  readMention: vi.fn(async (p: string) => `<file path="${p}">contents</file>`),
  runShell: vi.fn(async (c: string) => `Exit code: 0\nran ${c}`),
  ...over,
});

describe("expandTemplate", () => {
  it("$ARGUMENTS and $1 expanded, quoted args kept together", async () => {
    const d = deps();
    expect(await expandTemplate("Review $1 then $2 ($ARGUMENTS) $3.", '"src/a b.ts" \'x y\' z', d)).toBe(
      "Review src/a b.ts then x y (\"src/a b.ts\" 'x y' z) z.",
    );
    expect(await expandTemplate("Only $1 and $9", "one", d)).toBe("Only one and ");
    expect(splitArgs(' a  "b c"  d"e f"g ')).toEqual(["a", "b c", "de fg"]);
  });

  it("arguments are appended when the template has no placeholder", async () => {
    expect(await expandTemplate("Write tests.", "for parser", deps())).toBe("Write tests.\n\nfor parser");
    expect(await expandTemplate("Write tests.", "", deps())).toBe("Write tests.");
  });

  it("!cmd goes through shell permission and denial is inlined", async () => {
    const runShell = vi.fn(async (c: string) => (c.startsWith("git diff") ? "Exit code: 0\n+added" : "The user declined this action."));
    const d = deps({ runShell });
    const out = await expandTemplate("Diff:\n!`git diff $1`\nLog:\n!`git log`", "main", d);
    expect(runShell.mock.calls.map((c) => c[0])).toEqual(["git diff main", "git log"]);
    expect(out).toBe("Diff:\nExit code: 0\n+added\nLog:\nThe user declined this action.");
  });

  it("@path inlined", async () => {
    const d = deps();
    const out = await expandTemplate("Look at @src/app.ts, and mail me@example.com about `@not` this.", "", d);
    expect(d.readMention).toHaveBeenCalledTimes(1);
    expect(d.readMention).toHaveBeenCalledWith("src/app.ts");
    expect(out).toBe('Look at <file path="src/app.ts">contents</file>, and mail me@example.com about `@not` this.');
  });

  it("arguments are never scanned for ! or @", async () => {
    const d = deps();
    expect(await expandTemplate("Q: $ARGUMENTS", "what does !`rm x` do to @a.ts", d)).toBe("Q: what does !`rm x` do to @a.ts");
    expect(d.runShell).not.toHaveBeenCalled();
    expect(d.readMention).not.toHaveBeenCalled();
  });

  it("@$1 and @$ARGUMENTS read the path the user typed", async () => {
    const readMention = vi.fn(async (p: string) => `<file path="${p}">contents</file>`);
    const d = deps({ readMention });
    expect(await expandTemplate("Read @$1.", "src/x.ts", d)).toBe('Read <file path="src/x.ts">contents</file>.');
    expect(await expandTemplate("Read @$ARGUMENTS", "a.ts", d)).toBe('Read <file path="a.ts">contents</file>');
    expect(readMention.mock.calls.map((c) => c[0])).toEqual(["src/x.ts", "a.ts"]);
    // No argument: nothing to read.
    expect(await expandTemplate("Read @$1 now", "", d)).toBe("Read @ now");
    expect(readMention).toHaveBeenCalledTimes(2);
  });
});
