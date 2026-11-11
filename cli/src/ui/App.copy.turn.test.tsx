// Copying code on the full screen, round 2: modifier clicks, the footer hint, the whole turn,
// masking and click mapping with the welcome view and the working row. The clipboard is injected.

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

const asst = (text: string, id = "a1"): Entry => ({
  kind: "assistant",
  id,
  msg: { id, conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text }] } as Message,
});
const user = (id: string): Entry => ({ kind: "user", id, text: "go" });
const filler = Array.from({ length: 40 }, (_, i) => `filler ${i}`).join("\n\n");

function setup(entries: Entry[], extra: { send?: () => Promise<void> } = {}) {
  const copied: string[] = [];
  const session = { send: vi.fn(extra.send ?? (async () => {})), stop: vi.fn(), setModel: vi.fn(), dispose: vi.fn(async () => {}) };
  const r = render(
    <App
      folder="G:\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => session}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      initialEntries={entries}
      clipboard={async (t) => void copied.push(t)}
      mask={(t) => t.split("SECRET").join("••••")}
    />,
  );
  return { ...r, copied };
}

const rowOf = (frame: string | undefined, needle: string) => (frame ?? "").split("\n").findIndex((l) => l.includes(needle));
const click = (x: number, y: number, button = 0) => `\x1b[<${button};${x};${y}M`;

describe("clicking", () => {
  it("copies nothing for Shift, Alt or Ctrl clicks", async () => {
    const { stdin, lastFrame, copied } = setup([asst("```sh\nls\n```")]);
    await tick(20);
    const y = rowOf(lastFrame(), "ls") + 1;
    for (const b of [4, 8, 16, 12]) stdin.write(click(6, y, b));
    await tick(40);
    expect(copied).toEqual([]);
    stdin.write(click(6, y));
    await tick(40);
    expect(copied).toEqual(["ls"]);
  });

  it("shows the result in the footer when the transcript is scrolled up", async () => {
    const { stdin, lastFrame, copied } = setup([asst(`\`\`\`sh\nfirst\n\`\`\`\n\n${filler}`)]);
    await tick(20);
    for (let i = 0; i < 40; i++) stdin.write("\x1b[<64;1;1M");
    await tick(60);
    stdin.write(click(6, rowOf(lastFrame(), "first") + 1));
    await tick(40);
    expect(copied).toEqual(["first"]);
    const frame = lastFrame() ?? "";
    const footer = frame.split("\n").filter((l) => l.trim() !== "").pop() ?? "";
    expect(footer).toContain("Copied 1 line (sh).");
  });

  it("masks the success notice, in the transcript and the footer", async () => {
    const { stdin, lastFrame } = setup([asst("```SECRET\nx\n```")]);
    await tick(20);
    stdin.write(click(6, rowOf(lastFrame(), "x") + 1));
    await tick(40);
    expect(lastFrame()).toContain("Copied 1 line (••••).");
    expect(lastFrame()).not.toContain("(SECRET)");
  });

  it("an empty block is copied as an empty block", async () => {
    const { stdin, lastFrame, copied } = setup([asst("```\n```")]);
    await tick(20);
    stdin.write(click(6, rowOf(lastFrame(), "┌") + 1));
    await tick(40);
    expect(copied).toEqual([""]);
    expect(lastFrame()).toContain("Copied an empty block.");
  });

  it("maps rows with the welcome view showing", async () => {
    // No user message yet: the welcome view's lines come before the transcript's.
    const { stdin, lastFrame, copied } = setup([asst("```sh\nhello\n```")]);
    await tick(20);
    expect(lastFrame()).toContain("ZeeChat");
    stdin.write(click(6, rowOf(lastFrame(), "hello") + 1));
    await tick(40);
    expect(copied).toEqual(["hello"]);
  });

  it("maps rows while the working row is showing under the transcript", async () => {
    const entries = [user("u0"), asst(`\`\`\`sh\nfirst\n\`\`\`\n\n${filler}\n\n\`\`\`sh\nlast\n\`\`\``)];
    const { stdin, lastFrame, copied } = setup(entries, { send: () => new Promise<void>(() => {}) });
    await tick(20);
    stdin.write("more");
    await tick(40);
    stdin.write("\r");
    await tick(80);
    // Busy: the status row takes one row from the transcript, which follows the bottom.
    expect(lastFrame()).toContain("last");
    stdin.write(click(6, rowOf(lastFrame(), "last") + 1));
    await tick(40);
    expect(copied).toEqual(["last"]);
  });
});

describe("/copy over a turn", () => {
  async function run(cmd: string, entries: Entry[]) {
    const s = setup(entries);
    await tick(20);
    s.stdin.write(cmd);
    await tick(40);
    s.stdin.write("\r");
    await tick(80);
    return s;
  }

  it("finds code earlier in the same turn and numbers blocks across it", async () => {
    const turn = [user("u1"), asst("Install:\n\n```sh\nnpm i\n```", "a1"), asst("Then run it, nothing more to show.", "a2")];
    expect((await run("/copy", turn)).copied).toEqual(["npm i"]);
    const two = [user("u1"), asst("```sh\none\n```", "a1"), asst("```sh\ntwo\n```", "a2")];
    expect((await run("/copy 1", two)).copied).toEqual(["one"]);
    expect((await run("/copy 2", two)).copied).toEqual(["two"]);
    expect((await run("/copy", two)).copied).toEqual(["two"]);
  });

  it("doesn't reach back into an earlier turn", async () => {
    const turns = [user("u1"), asst("```sh\nold\n```", "a1"), user("u2"), asst("just words", "a2")];
    const s = await run("/copy", turns);
    expect(s.copied).toEqual([]);
    expect(s.lastFrame()).toContain("No code in the last reply.");
  });
});
