// Copying code on the full screen: a click on a code block, and `/copy`. The clipboard is injected.

import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../../../src/engine/types";
import type { ModelRef } from "../config/state";
import { App, type ModelChoice } from "./App";
import { PromptBridge } from "./promptBridge";
import { tick } from "./testkit";
import type { Entry } from "./Transcript";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [{ ref: MODEL, label: "m1", provider: "Local" }];

const TEXT = "Here you go:\n\n```typescript\nconst a = 1;\n\tconst b = 2;\n```\n\nand a shell one:\n\n```\nls -la\n```\n\ndone";
const asst = (text: string): Entry => ({
  kind: "assistant",
  id: "a1",
  msg: { id: "a1", conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text }] } as Message,
});

function setup(opts: { entries?: Entry[]; mouse?: boolean; clipboard?: (t: string) => Promise<void> } = {}) {
  const copied: string[] = [];
  const clipboard = opts.clipboard ?? vi.fn(async (t: string) => void copied.push(t));
  const session = { send: vi.fn(async () => {}), stop: vi.fn(), setModel: vi.fn(), dispose: vi.fn(async () => {}) };
  const r = render(
    <App
      folder="G:\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => session}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      initialEntries={opts.entries ?? [asst(TEXT)]}
      clipboard={clipboard}
      mask={(t) => t.split("SECRET").join("••••")}
      {...(opts.mouse !== undefined ? { mouse: opts.mouse } : {})}
    />,
  );
  return { ...r, copied };
}

const rowOf = (frame: string | undefined, needle: string) => (frame ?? "").split("\n").findIndex((l) => l.includes(needle));
/** The press of the left button at the 1-based screen column `x` and row `y`. */
const click = (x: number, y: number) => `\x1b[<0;${x};${y}M`;

describe("copy code on the screen", () => {
  it("shows the hint by mouse mode", async () => {
    const on = setup();
    await tick(20);
    expect(on.lastFrame()).toContain("click to copy");
    const off = setup({ mouse: false });
    await tick(20);
    expect(off.lastFrame()).not.toContain("click to copy");
    expect(off.lastFrame()).toContain("─ /copy");
  });

  it("copies the block under a click, from its header and from a code row, with CRLF and a notice", async () => {
    const { stdin, lastFrame, copied } = setup();
    await tick(20);
    const frame = lastFrame();
    const head = rowOf(frame, "typescript");
    expect(head).toBeGreaterThan(1);
    stdin.write(click(10, head + 1));
    await tick(40);
    expect(copied).toEqual(["const a = 1;\r\n\tconst b = 2;"]);
    expect(lastFrame()).toContain("Copied 2 lines (typescript).");
    // A code row of the other block.
    stdin.write(click(6, rowOf(lastFrame(), "ls -la") + 1));
    await tick(40);
    expect(copied[1]).toBe("ls -la");
    expect(lastFrame()).toContain("Copied 1 line.");
  });

  it("does nothing for a click elsewhere, a release, a drag or a right click", async () => {
    const { stdin, lastFrame, copied } = setup();
    await tick(20);
    const frame = lastFrame();
    const prose = rowOf(frame, "Here you go");
    const code = rowOf(frame, "const a = 1;");
    stdin.write(click(10, prose + 1));
    stdin.write(click(1, code + 1)); // the padding column
    stdin.write(click(10, 1)); // the header bar
    stdin.write(`\x1b[<0;10;${code + 1}m`); // release
    stdin.write(`\x1b[<32;10;${code + 1}M`); // drag
    stdin.write(`\x1b[<2;10;${code + 1}M`); // right button
    await tick(40);
    expect(copied).toEqual([]);
    expect(lastFrame()).not.toContain("Copied");
  });

  it("a click doesn't type anything into the message box", async () => {
    const { stdin, lastFrame } = setup();
    await tick(20);
    stdin.write(click(10, 5));
    await tick(30);
    expect(lastFrame()).not.toMatch(/<0;/);
  });

  it("copies the right block after scrolling", async () => {
    const filler = Array.from({ length: 40 }, (_, i) => `filler ${i}`).join("\n\n");
    const { stdin, lastFrame, copied } = setup({ entries: [asst(`\`\`\`sh\nfirst\n\`\`\`\n\n${filler}\n\n\`\`\`sh\nlast\n\`\`\``)] });
    await tick(20);
    // At the bottom: the last block is on screen.
    stdin.write(click(6, rowOf(lastFrame(), "last") + 1));
    await tick(40);
    expect(copied).toEqual(["last"]);
    // Scroll to the top with the wheel.
    for (let i = 0; i < 40; i++) stdin.write("\x1b[<64;1;1M");
    await tick(60);
    expect(lastFrame()).toContain("first");
    stdin.write(click(6, rowOf(lastFrame(), "first") + 1));
    await tick(40);
    expect(copied).toEqual(["last", "first"]);
  });

  it("says why when the clipboard fails, masked", async () => {
    const { stdin, lastFrame } = setup({
      clipboard: async () => {
        throw new Error("Couldn't copy to the clipboard: SECRET went wrong");
      },
    });
    await tick(20);
    stdin.write(click(10, rowOf(lastFrame(), "ls -la") + 1));
    await tick(40);
    expect(lastFrame()).toContain("Couldn't copy to the clipboard: •••• went wrong");
    expect(lastFrame()).not.toContain("SECRET");
  });
});

describe("/copy", () => {
  async function run(cmd: string, entries?: Entry[]) {
    const s = setup(entries ? { entries } : {});
    await tick(20);
    s.stdin.write(cmd);
    await tick(40);
    s.stdin.write("\r");
    await tick(80);
    return s;
  }

  it("copies the last code block, the Nth, or the whole reply", async () => {
    let s = await run("/copy");
    expect(s.copied).toEqual(["ls -la"]);
    expect(s.lastFrame()).toContain("Copied 1 line.");
    s = await run("/copy 1");
    expect(s.copied).toEqual(["const a = 1;\r\n\tconst b = 2;"]);
    expect(s.lastFrame()).toContain("Copied 2 lines (typescript).");
    s = await run("/copy all");
    expect(s.copied).toEqual([TEXT.replace(/\n/g, "\r\n")]);
    expect(s.lastFrame()).toContain("Copied the whole reply");
  });

  it("says what's missing", async () => {
    expect((await run("/copy 3")).lastFrame()).toContain("There's no code block 3 (the last reply has 2).");
    expect((await run("/copy", [asst("just words")])).lastFrame()).toContain("No code in the last reply.");
    const none = await run("/copy", []);
    expect(none.lastFrame()).toContain("Nothing to copy yet.");
    expect(none.copied).toEqual([]);
  });

  it("works with the mouse off", async () => {
    const s = setup({ mouse: false });
    await tick(20);
    s.stdin.write("/copy");
    await tick(40);
    s.stdin.write("\r");
    await tick(80);
    expect(s.copied).toEqual(["ls -la"]);
  });
});
