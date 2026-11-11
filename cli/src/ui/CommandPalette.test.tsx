import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../../../src/engine/types";
import type { SessionUi } from "../agent/session";
import type { CommandDef } from "../commands/registry";
import { builtinCommands } from "../commands/registry";
import type { ModelRef } from "../config/state";
import { App, type ModelChoice, type SessionLike } from "./App";
import { CommandPalette, filterCommands } from "./CommandPalette";
import { PromptBridge } from "./promptBridge";
import { tick } from "./testkit";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [
  { ref: MODEL, label: "m1", provider: "Local" },
  { ref: { providerId: "p1", modelId: "m2" }, label: "m2", provider: "Local" },
];

const custom: CommandDef[] = [
  { name: "review", description: "Review the \x1b[31mdiff\x07", source: "C:\\p\\.zeechat\\commands\\review.md", template: "Review $1\n!`git diff`", model: "Local/m2" },
  { name: "git:commit", description: "Write a commit message", source: "settings", template: "Commit" },
];

function fakeSession() {
  const sent: Array<{ text: string; model?: ModelRef }> = [];
  const shell: string[] = [];
  const s = {
    sent,
    shell,
    async send(text: string, ui: SessionUi, opts?: { model?: ModelRef }): Promise<void> {
      sent.push({ text, ...(opts?.model ? { model: opts.model } : {}) });
      const m: Message = { id: "a1", conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text: "ok" }] };
      ui.onAssistant(m);
    },
    async runShell(cmd: string): Promise<string> {
      shell.push(cmd);
      return "The user declined this action.";
    },
    stop: vi.fn<() => void>(),
    setModel: vi.fn<(m: ModelRef) => void>(),
    dispose: vi.fn(async () => {}),
  };
  return s satisfies SessionLike;
}

function setup(change?: (s: ReturnType<typeof fakeSession>) => void) {
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const r = render(
    <App
      folder="C:\\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => {
        const s = fakeSession();
        change?.(s);
        sessions.push(s);
        return s;
      }}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      commands={[...builtinCommands(), ...custom]}
    />,
  );
  return { ...r, sessions };
}

describe("filterCommands", () => {
  it("matches names first, then descriptions, fuzzily", () => {
    const cmds = [...builtinCommands(), ...custom];
    const names = (q: string) => filterCommands(q, cmds).map((c) => c.name);
    expect(names("")[0]).toBe("model");
    expect(names("rev")[0]).toBe("review");
    expect(names("gc")).toContain("git:commit");
    // "permission" only in a description: listed after name matches.
    expect(names("rule")).toContain("permissions");
    expect(names("zzz")).toEqual([]);
  });
});

describe("CommandPalette", () => {
  it("shows up to 8 with descriptions, cleaned, Enter picks, Esc cancels", async () => {
    const many: CommandDef[] = Array.from({ length: 12 }, (_, i) => ({ name: `c${i}`, description: `desc ${i}`, source: "settings", template: "x" }));
    const onPick = vi.fn();
    const onCancel = vi.fn();
    const { lastFrame, stdin } = render(<CommandPalette query="" commands={[...many, ...custom]} width={80} onPick={onPick} onCancel={onCancel} />);
    await tick(10);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/c0");
    expect(frame).toContain("desc 0");
    expect(frame).toContain("/c7");
    expect(frame).not.toContain("/c8");
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("\r");
    await tick(20);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ name: "c1" }));
    stdin.write("\x1b");
    await tick(20);
    expect(onCancel).toHaveBeenCalled();
  });

  it("never shows control characters from a command file", async () => {
    const { lastFrame } = render(<CommandPalette query="rev" commands={custom} width={80} onPick={() => {}} onCancel={() => {}} />);
    await tick(10);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Review the [31mdiff");
    expect(frame).not.toContain("\x1b[31m");
    expect(frame).not.toContain("\x07");
  });
});

describe("the palette in the app", () => {
  it("filters as you type", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("/");
    await tick(30);
    expect(lastFrame()).toContain("/model");
    // (Eight rows: the built-ins fill them; custom commands follow below.)
    expect(lastFrame()).toContain("/sessions");
    stdin.write("he");
    await tick(30);
    expect(lastFrame()).toContain("/help");
    expect(lastFrame()).not.toContain("/model");
  });

  it("Enter runs, Esc closes", async () => {
    const { stdin, lastFrame, sessions } = setup();
    await tick(10);
    stdin.write("/mo");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    expect(lastFrame()).toContain("Choose a model");
    stdin.write("\x1b");
    await tick(20);
    stdin.write("/");
    await tick(30);
    expect(lastFrame()).toContain("/agent");
    stdin.write("\x1b");
    await tick(30);
    expect(lastFrame()).not.toContain("/agent");
    // Esc closed the palette; it didn't stop a turn.
    expect(sessions[0].stop).not.toHaveBeenCalled();
  });

  it("Tab completes the name so arguments can follow", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("/rev");
    await tick(30);
    stdin.write("\t");
    await tick(30);
    expect(lastFrame()).toContain("> /review");
    expect(lastFrame()).not.toContain("Review the");
  });

  it("unknown /x still shows the round-1 message", async () => {
    const { stdin, lastFrame, sessions } = setup();
    await tick(10);
    stdin.write("/x");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    // (The palette lists /exit for "x", but Enter only takes a name the text starts, or one picked with Up/Down.)
    expect(lastFrame()).toContain("Unknown command /x. Type /help for the list.");
    expect(sessions[0].sent).toEqual([]);
  });

  it("Up/Down picks a listed command for Enter", async () => {
    const { stdin, lastFrame, sessions } = setup();
    await tick(10);
    stdin.write("/");
    await tick(30);
    for (let i = 0; i < 4; i++) {
      stdin.write("\x1b[B");
      await tick(20);
    }
    stdin.write("\r");
    await tick(40);
    // The fifth listed is /new (after /model, /plan, /build, /agent): a fresh session.
    expect(sessions).toHaveLength(2);
    expect(lastFrame()).not.toContain("/review");
  });

  it("a / later in the text doesn't open it", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("a /");
    await tick(30);
    expect(lastFrame()).not.toContain("/review");
  });

  it("a custom command runs !cmd as a shown tool call, then sends with its model for that turn", async () => {
    const { stdin, lastFrame, sessions } = setup();
    await tick(10);
    stdin.write("/review src/a.ts");
    await tick(40);
    stdin.write("\r");
    await tick(80);
    expect(sessions[0].shell).toEqual(["git diff"]);
    expect(sessions[0].sent).toEqual([{ text: "Review src/a.ts\nThe user declined this action.", model: { providerId: "p1", modelId: "m2" } }]);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("> /review src/a.ts");
    expect(frame).toMatch(/shell\s+git diff\s+declined/);
    // The model switch is for that one turn only.
    expect(sessions[0].setModel).not.toHaveBeenCalled();
  });

  it("/help lists built-ins and custom commands with descriptions", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("/help");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/permissions");
    expect(frame).toContain("/git:commit");
    expect(frame).toContain("Write a commit message");
  });

  it("Esc while a !command waits on its permission prompt sends nothing", async () => {
    let answer: ((r: string) => void) | undefined;
    const { stdin, lastFrame, sessions } = setup((s) => {
      s.runShell = (cmd: string) => {
        s.shell.push(cmd);
        return new Promise<string>((r) => (answer = r));
      };
      s.stop.mockImplementation(() => answer?.("The user stopped the turn."));
    });
    await tick(10);
    stdin.write("/review a");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    expect(sessions[0].shell).toEqual(["git diff"]);
    expect(lastFrame()).toContain("Esc to stop");
    stdin.write("\x1b");
    await tick(60);
    expect(sessions[0].stop).toHaveBeenCalled();
    expect(sessions[0].sent).toEqual([]);
    expect(lastFrame()).not.toContain("Esc to stop");
  });

  it("a pasted /x with a line break doesn't submit", async () => {
    const { stdin, lastFrame, sessions } = setup();
    await tick(10);
    stdin.write("\x1b[200~");
    stdin.write("/x\n");
    stdin.write("\x1b[201~");
    await tick(80);
    // A paste split by the terminal: Enter in the chunk, more text right after.
    stdin.write("/y\r");
    stdin.write("z");
    await tick(80);
    expect(lastFrame()).not.toContain("Unknown command");
    expect(sessions[0].sent).toEqual([]);
  });

  it("Esc with a turn running and the palette closed still stops it", async () => {
    const { stdin, sessions } = setup((s) => {
      s.send = () => new Promise<void>(() => {});
    });
    await tick(10);
    stdin.write("hello");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    stdin.write("/");
    await tick(30);
    stdin.write("\x1b"); // closes the palette only
    await tick(30);
    expect(sessions[0].stop).not.toHaveBeenCalled();
    stdin.write("\x1b");
    await tick(30);
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it("a template that expands to nothing says so", async () => {
    const { stdin, lastFrame, sessions } = render2();
    await tick(10);
    stdin.write("/blank");
    await tick(40);
    stdin.write("\r");
    await tick(60);
    expect(lastFrame()).toContain("/blank is empty.");
    expect(lastFrame()).not.toContain("Esc to stop");
    expect(sessions[0].sent).toEqual([]);
  });
});

function render2() {
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const r = render(
    <App
      folder="C:\\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => {
        const s = fakeSession();
        sessions.push(s);
        return s;
      }}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      commands={[...builtinCommands(), { name: "blank", description: "Nothing", source: "settings", template: "  \n" }]}
    />,
  );
  return { ...r, sessions };
}
