import { render } from "ink-testing-library";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../../../src/engine/types";
import type { SessionUi } from "../agent/session";
import type { ModelRef } from "../config/state";
import type { ListedRule } from "../permissions/gate";
import type { PromptAnswer, PromptRequest } from "../permissions/types";
import type { UndoResult } from "../snapshots/undo";
import { App, type ModelChoice, type SessionLike } from "./App";
import { builtinAgents, type AgentDef } from "../agents/registry";
import { builtinCommands } from "../commands/registry";
import type { TrustAnswer, TrustCheck } from "../trust/apply";
import { resolveKeybinds } from "./keybinds";
import { seg } from "./lines";
import { PromptBridge } from "./promptBridge";
import { tick } from "./testkit";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [
  { ref: MODEL, label: "m1", provider: "Local" },
  { ref: { providerId: "p1", modelId: "m2" }, label: "m2", provider: "Local" },
];

const reply = (text: string, tokensIn?: number): Message => ({
  id: "a1",
  conversationId: "s",
  role: "assistant",
  createdAt: 1,
  parts: [{ type: "text", text }],
  ...(tokensIn ? { meta: { tokensIn } } : {}),
});

function fakeSession(answer = "Hi there") {
  const sent: string[] = [];
  return {
    sent,
    async send(text: string, ui: SessionUi): Promise<void> {
      sent.push(text);
      ui.onAssistant(reply(answer, 2_000));
    },
    stop: vi.fn<() => void>(),
    setModel: vi.fn<(m: ModelRef) => void>(),
    dispose: vi.fn(async () => {}),
  };
}

function setup(opts: { limit?: number } = {}) {
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const createSession = vi.fn(() => {
    const s = fakeSession(sessions.length === 0 ? "Hi there" : "Fresh start");
    sessions.push(s);
    return s;
  });
  const onExit = vi.fn();
  const onModelChange = vi.fn();
  const prompts = new PromptBridge();
  const r = render(
    <App
      folder={"G:\\projects\\shop-api"}
      models={MODELS}
      initialModel={MODEL}
      createSession={createSession}
      prompts={prompts}
      contextLimit={() => opts.limit}
      onModelChange={onModelChange}
      onExit={onExit}
    />,
  );
  return { ...r, sessions, createSession, onExit, onModelChange, prompts };
}

async function type(stdin: { write(s: string): void }, text: string) {
  stdin.write(text);
  await tick(40);
  stdin.write("\r");
  await tick(80);
}

describe("App", () => {
  it("shows the header, the folder and the model", async () => {
    const { lastFrame } = setup();
    await tick(10);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("ZeeChat");
    expect(frame).toContain("G:\\projects\\shop-api");
    expect(frame).toContain("m1");
    expect(frame).toContain("/ commands · @ files · Esc stop");
  });

  it("sends a message and shows the reply and the context used", async () => {
    const { stdin, lastFrame, sessions } = setup({ limit: 10_000 });
    await tick(10);
    await type(stdin, "hello");
    expect(sessions[0].sent).toEqual(["hello"]);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("> hello");
    expect(frame).toContain("Hi there");
    expect(frame).toContain("20% · 2.0k tokens");
  });

  it("calls session.stop() on Esc", async () => {
    const { stdin, sessions } = setup();
    await tick(10);
    stdin.write("\x1b");
    await tick();
    expect(sessions[0].stop).toHaveBeenCalled();
  });

  it("resets the transcript on /new", async () => {
    const { stdin, lastFrame, sessions, createSession } = setup();
    await tick(10);
    await type(stdin, "hello");
    expect(lastFrame()).toContain("Hi there");
    await type(stdin, "/new");
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(sessions[0].dispose).toHaveBeenCalled();
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("Hi there");
    expect(frame).not.toContain("> hello");
    await type(stdin, "again");
    expect(sessions[1].sent).toEqual(["again"]);
    expect(lastFrame()).toContain("Fresh start");
  });

  it("exits on Ctrl+C twice, warning after the first", async () => {
    const { stdin, lastFrame, onExit } = setup();
    await tick(10);
    stdin.write("\x03");
    await tick();
    expect(lastFrame()).toContain("Press Ctrl+C again to exit");
    expect(onExit).not.toHaveBeenCalled();
    stdin.write("\x03");
    await tick();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("exits on /exit", async () => {
    const { stdin, onExit } = setup();
    await tick(10);
    await type(stdin, "/exit");
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("lists the commands on /help", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    await type(stdin, "/help");
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/skills");
    expect(frame).toContain("Ctrl+Z in an empty box undoes");
    // The list is taller than the test screen: its top is a page up.
    stdin.write("\x1b[5~");
    await tick(40);
    expect(lastFrame()).toContain("/undo");
    expect(lastFrame()).toContain("/git");
    expect(lastFrame()).toContain("/model");
    expect(lastFrame()).toContain("/new");
  });

  it("/permissions lists the rules, d removes a saved one, Esc closes", async () => {
    let rules: ListedRule[] = [
      { tool: "shell", pattern: "npm test*", effect: "allow", source: "C:\\u\\s.json", saved: false },
      { tool: "mcp", pattern: "mcp__gh__x", effect: "allow", source: "saved in permissions.json", saved: true },
    ];
    const remove = vi.fn(async (r: ListedRule) => {
      rules = rules.filter((x) => x !== r);
    });
    const { stdin, lastFrame } = render(
      <App
        folder="C:\\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => fakeSession()}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
        permissions={{ list: () => rules, remove }}
      />,
    );
    await tick(10);
    await type(stdin, "/permissions");
    expect(lastFrame()).toContain("npm test*");
    expect(lastFrame()).toContain("mcp__gh__x");
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("d");
    await tick();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(lastFrame()).not.toMatch(/allow\s+mcp\s+mcp__gh__x/);
    expect(lastFrame()).toContain('Removed mcp "mcp__gh__x".');
    stdin.write("\x1b");
    await tick();
    expect(lastFrame()).not.toContain("npm test*");
    expect(lastFrame()).toContain("/help");
  });

  function autoControl(trusted = true) {
    let on = false;
    const set = vi.fn(async (v: boolean) => {
      on = v;
    });
    const rules = (): ListedRule[] => (on ? [{ tool: "auto", pattern: "auto-approve (saved)", effect: "allow", source: "saved in permissions.json", saved: true }] : []);
    const remove = vi.fn(async (r: ListedRule) => {
      if (r.tool === "auto") on = false;
    });
    return { control: { on: () => on, trusted: () => trusted, set }, permissions: { list: rules, remove }, set, remove };
  }

  function autoApp(trusted = true) {
    const a = autoControl(trusted);
    const r = render(
      <App
        folder="C:\\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => fakeSession()}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
        permissions={a.permissions}
        autoApprove={a.control}
      />,
    );
    return { ...r, ...a };
  }

  it("/auto on and /auto off: saved through the control, shown in the header and the footer", async () => {
    const { stdin, lastFrame, set } = autoApp();
    await tick(10);
    await type(stdin, "/auto");
    expect(lastFrame()).toContain("Auto-approve is off for this project.");
    expect(lastFrame()).not.toContain("auto-approve on");
    await type(stdin, "/auto on");
    expect(set).toHaveBeenLastCalledWith(true);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Auto-approve is on for this project");
    expect(frame.split("\n")[0]).toMatch(/auto build · m1/);
    expect(frame).toContain("auto-approve on · /auto off");
    await type(stdin, "/auto off");
    expect(set).toHaveBeenLastCalledWith(false);
    expect(lastFrame()).toContain("Auto-approve is off: actions ask as usual.");
    expect((lastFrame() ?? "").split("\n")[0]).not.toMatch(/auto build/);
    expect(lastFrame()).not.toContain("auto-approve on ·");
    await type(stdin, "/auto maybe");
    expect(lastFrame()).toContain('/auto takes "on", "off" or nothing, not "maybe".');
  });

  it("/auto in a folder that isn't trusted refuses", async () => {
    const { stdin, lastFrame, set } = autoApp(false);
    await tick(10);
    await type(stdin, "/auto on");
    expect(lastFrame()).toContain("Auto-approve needs a trusted folder.");
    expect(set).not.toHaveBeenCalled();
    await type(stdin, "/auto");
    expect(lastFrame()).not.toContain("Auto-approve is off for this project.");
  });

  it("/permissions lists auto-approve and d turns it off", async () => {
    const { stdin, lastFrame, remove } = autoApp();
    await tick(10);
    await type(stdin, "/auto on");
    await type(stdin, "/permissions");
    expect(lastFrame()).toContain("auto-approve (saved)");
    stdin.write("d");
    await tick();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Auto-approve is off.");
    stdin.write("\x1b");
    await tick();
    expect((lastFrame() ?? "").split("\n")[0]).not.toMatch(/auto build/);
  });

  it("switches model with /model", async () => {
    const { stdin, lastFrame, sessions, onModelChange } = setup();
    await tick(10);
    await type(stdin, "/model");
    // grouped under the provider's name
    expect(lastFrame()).toMatch(/Local\s*\n\s*> m1 {2}\(current\)\s*\n {3}m2/);
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("\r");
    await tick();
    expect(sessions[0].setModel).toHaveBeenCalledWith({ providerId: "p1", modelId: "m2" });
    expect(onModelChange).toHaveBeenCalledWith({ providerId: "p1", modelId: "m2" });
    expect(lastFrame()).toContain("m2");
  });

  it("scrolls with PgUp and PgDn and follows the bottom again", async () => {
    const createSession = () => fakeSession();
    const notices = Array.from({ length: 60 }, (_, i) => `notice number ${i}`);
    const { stdin, lastFrame } = render(
      <App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={createSession} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} notices={notices} />,
    );
    await tick(10);
    expect(lastFrame()).toContain("notice number 59");
    expect(lastFrame()).not.toContain("notice number 0\n");
    stdin.write("\x1b[5~");
    await tick(20);
    expect(lastFrame()).not.toContain("notice number 59");
    expect(lastFrame()).toContain("PgDn to follow");
    for (let i = 0; i < 20; i++) stdin.write("\x1b[6~");
    await tick(20);
    expect(lastFrame()).toContain("notice number 59");
  });

  it("expands thinking with Tab", async () => {
    const createSession = (): SessionLike => ({
      async send(_t: string, ui: SessionUi) {
        ui.onAssistant({ ...reply("Done"), parts: [{ type: "reasoning", text: "secret plan" }, { type: "text", text: "Done" }] });
      },
      stop() {},
      setModel() {},
      async dispose() {},
    });
    const { stdin, lastFrame } = render(
      <App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={createSession} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} />,
    );
    await tick(10);
    await type(stdin, "go");
    expect(lastFrame()).toContain("▸ Thinking");
    expect(lastFrame()).not.toContain("secret plan");
    stdin.write("\t");
    await tick(20);
    expect(lastFrame()).toContain("secret plan");
  });

  it("replaces the input with a permission prompt until answered", async () => {
    const { stdin, lastFrame, prompts } = setup();
    await tick(10);
    const answer = prompts.ask({
      kind: "shell",
      title: "Run a shell command",
      detail: "npm test",
      options: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }],
    });
    await tick();
    expect(lastFrame()).toContain("Run a shell command");
    stdin.write("1");
    await tick(20);
    expect(lastFrame()).toContain("Run a shell command");
    await tick(400);
    stdin.write("1");
    await tick(150);
    // A digit only moves the selection; the lone Enter answers.
    expect(lastFrame()).toContain("Run a shell command");
    stdin.write("\r");
    await expect(answer).resolves.toEqual({ option: "once" });
    await tick();
    expect(lastFrame()).not.toContain("Run a shell command");
  });

  it("the working line's clock starts with the turn, even if a prompt was open first, and resets for the next turn", async () => {
    let release: (() => void) | undefined;
    const s = fakeSession();
    s.send = async (text: string) => {
      s.sent.push(text);
      await new Promise<void>((res) => (release = res));
    };
    const prompts = new PromptBridge();
    const r = render(<App folder="C:\p" models={MODELS} initialModel={MODEL} createSession={() => s} prompts={prompts} contextLimit={() => undefined} onExit={() => {}} />);
    await tick(10);
    r.stdin.write("go");
    await tick(40);
    r.stdin.write("\r");
    await tick(80);
    const answer = prompts.ask({ kind: "shell", title: "Run a shell command", detail: "npm test", options: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }] });
    await tick(2200);
    expect(r.lastFrame()).toContain("Run a shell command");
    r.stdin.write("1");
    await tick(150);
    r.stdin.write("\r");
    await answer;
    await tick(200);
    expect(r.lastFrame()).toMatch(/ [2-4]s · Esc to stop/);
    release?.();
    await tick(200);
    expect(r.lastFrame()).not.toContain("to stop");
    r.stdin.write("again");
    await tick(40);
    r.stdin.write("\r");
    await tick(300);
    expect(r.lastFrame()).toMatch(/ 0s · Esc to stop/);
    release?.();
    await tick(100);
  });

  it("fits a long command's prompt on a 24-row screen and lets PgDn read it to the end", async () => {
    const { stdin, lastFrame, prompts } = setup();
    await tick(10);
    const detail = Array.from({ length: 30 }, (_, i) => `echo line${i + 1}`).join("\n");
    const answer = prompts.ask({ kind: "shell", title: "Run a shell command", detail, options: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }] });
    await tick();
    let frame = lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    expect(frame).toContain("ZeeChat");
    expect(frame).toContain("PgUp/PgDn to read all");
    expect(frame).not.toContain("Allow once");
    await tick(400);
    for (let i = 0; i < 12; i++) {
      stdin.write("\x1b[6~");
      await tick(10);
    }
    frame = lastFrame() ?? "";
    expect(frame).toContain("echo line30");
    expect(frame).toContain("1. Allow once");
    stdin.write("1");
    await tick(150);
    stdin.write("\r");
    await expect(answer).resolves.toEqual({ option: "once" });
  });

  it("closes the model picker when a permission prompt arrives, and Esc still stops", async () => {
    const { stdin, lastFrame, prompts, sessions } = setup();
    await tick(10);
    await type(stdin, "/model");
    expect(lastFrame()).toContain("Choose a model");
    void prompts.ask({ kind: "shell", title: "Run a shell command", detail: "npm test", options: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }] });
    await tick();
    expect(lastFrame()).not.toContain("Choose a model");
    expect(lastFrame()).toContain("Run a shell command");
    stdin.write("\x1b");
    await tick();
    expect(sessions[0].stop).toHaveBeenCalled();
  });

  it("closes the permission prompt when its signal aborts", async () => {
    const { lastFrame, prompts } = setup();
    await tick(10);
    const ac = new AbortController();
    void prompts.ask({ kind: "outside", title: "read: a path outside the project folder", detail: "C:\\x", options: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }] }, ac.signal);
    await tick();
    expect(lastFrame()).toContain("outside the project folder");
    ac.abort();
    await tick();
    expect(lastFrame()).not.toContain("outside the project folder");
  });
});

describe("screen polish", () => {
  const editCall = (id: string, path: string, from: string, to: string): Message["parts"][number] => ({
    type: "tool_call",
    id,
    name: "edit",
    args: { path, old_string: `${from}\n`, new_string: `${to}\n` },
    status: "done",
    result: `Edited ${path}: +1 −1 lines`,
  });

  function polishApp(parts: Message["parts"], extra: Partial<ComponentProps<typeof App>> = {}) {
    const session = (): SessionLike => ({
      async send(_t: string, ui: SessionUi) {
        ui.onAssistant({ ...reply("Done"), parts });
      },
      stop() {},
      setModel() {},
      async dispose() {},
    });
    return render(
      <App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={session} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} {...extra} />,
    );
  }

  it("header shows the agent, the model and the git branch, refreshed after a turn", async () => {
    let calls = 0;
    const gitStatus = vi.fn(async () => (++calls === 1 ? { branch: "main", dirty: false } : { branch: "main", dirty: true }));
    const { stdin, lastFrame } = polishApp([{ type: "text", text: "ok" }], { gitStatus });
    await tick(20);
    expect(lastFrame()!.split("\n")[0]).toMatch(/◆ ZeeChat {2,}C:\\+p {2}· {2}main ✓ +build · m1$/);
    await type(stdin, "go");
    expect(gitStatus).toHaveBeenCalledTimes(2);
    expect(lastFrame()!.split("\n")[0]).toContain("main ●");
  });

  it("welcome view until the first message", async () => {
    const { stdin, lastFrame } = polishApp([{ type: "text", text: "ok" }], {
      welcome: { providers: 0, mcp: Promise.resolve(["github"]) },
      createSession: () => ({ ...fakeSession(), instructionFiles: ["AGENTS.md"] }),
    });
    await tick(20);
    const frame = lastFrame() ?? "";
    for (const t of ["/ commands", "@ files", "/theme looks", "Ctrl+C twice to quit", "AGENTS.md", "github"]) expect(frame).toContain(t);
    await type(stdin, "hello");
    expect(lastFrame()).not.toContain("/theme looks");
  });

  it("stopped marker after Esc", async () => {
    const session = (): SessionLike => {
      let end: (() => void) | undefined;
      return {
        send: (_t: string, ui: SessionUi) =>
          new Promise<void>((res) => {
            ui.onAssistant(reply("partial"));
            end = res;
          }),
        stop: () => end?.(),
        setModel() {},
        async dispose() {},
      };
    };
    const { stdin, lastFrame } = render(
      <App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={session} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} />,
    );
    await tick(10);
    await type(stdin, "go");
    expect(lastFrame()).not.toContain("Stopped");
    stdin.write("\x1b");
    await tick(60);
    expect(lastFrame()).toMatch(/partial\s*\n\s*⊘ Stopped/);
  });

  it("a failed turn or a full context is not marked as stopped", async () => {
    const failing = (): SessionLike => ({
      send: async () => Promise.reject(new Error("network down")),
      stop() {},
      setModel() {},
      async dispose() {},
    });
    const a = render(<App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={failing} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} />);
    await tick(10);
    await type(a.stdin, "go");
    expect(a.lastFrame()).toContain("network down");
    expect(a.lastFrame()).not.toContain("Stopped");
    a.unmount();
    const b = render(
      <App
        folder="C:\\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => ({
          async send(_t: string, ui: SessionUi) {
            ui.onAssistant({ ...reply("partial"), meta: { error: "The conversation is too long for this model's context window." } });
          },
          stop() {},
          setModel() {},
          async dispose() {},
        })}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
      />,
    );
    await tick(10);
    await type(b.stdin, "go");
    expect(b.lastFrame()).toContain("context window");
    expect(b.lastFrame()).not.toContain("Stopped");
  });

  it("Up/Down go to the command palette while it is open, not to the transcript", async () => {
    const { stdin, lastFrame } = polishApp([editCall("c1", "a.ts", "alpha-old", "alpha-new"), editCall("c2", "b.ts", "beta-old", "beta-new")]);
    await tick(10);
    await type(stdin, "go");
    stdin.write("/");
    await tick(40);
    expect(lastFrame()).toContain("/model"); // the palette lists only the first few commands
    stdin.write("\x1b[A");
    await tick(20);
    stdin.write("\x1b[A");
    await tick(20);
    stdin.write("\x1b");
    await tick(20);
    stdin.write("\x7f");
    await tick(20);
    // No block was focused by those Ups: Tab opens the latest one, not the first.
    stdin.write("\t");
    await tick(20);
    expect(lastFrame()).toContain("+beta-new");
    expect(lastFrame()).not.toContain("alpha-new");
  });

  it("/config reload changes the diff style at once (tui.diff_style beats the start-up value)", async () => {
    const reload = vi.fn(async () => ({ notices: ["Settings reloaded."], commands: builtinCommands(), tui: { diffStyle: "split" as const } }));
    const config = { lines: () => [[seg("x")]], open: vi.fn(async () => ""), openFile: vi.fn(async () => true), reload };
    const r = polishApp([editCall("c1", "a.ts", "alpha-old", "alpha-new")], { diffStyle: "unified", config });
    Object.defineProperty(r.stdout, "columns", { value: 150 });
    r.stdout.emit("resize");
    const { stdin, lastFrame } = r;
    await tick(10);
    await type(stdin, "go");
    stdin.write("\t");
    await tick(30);
    const row = (f: string | undefined) => (f ?? "").split("\n").find((l) => l.includes("alpha-old")) ?? "";
    expect(row(lastFrame())).not.toContain("alpha-new");
    await type(stdin, "/config");
    stdin.write("r");
    await tick(40);
    stdin.write("\x1b");
    await tick(30);
    expect(row(lastFrame())).toContain("alpha-new");
  });

  it("counts a running shell command's seconds, then shows the time it took", async () => {
    let finish: (() => void) | undefined;
    const shell = (status: "running" | "done"): Message => ({
      ...reply(""),
      parts: [{ type: "tool_call", id: "s1", name: "shell", args: { command: "npm test" }, status, ...(status === "done" ? { result: "Exit code: 0\nok" } : {}) }],
    });
    const session = (): SessionLike => ({
      send: (_t: string, ui: SessionUi) =>
        new Promise<void>((res) => {
          ui.onAssistant(shell("running"));
          finish = () => {
            ui.onAssistant(shell("done"));
            res();
          };
        }),
      stop() {},
      setModel() {},
      async dispose() {},
    });
    const { stdin, lastFrame } = render(
      <App folder="C:\\p" models={MODELS} initialModel={MODEL} createSession={session} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} />,
    );
    await tick(10);
    await type(stdin, "go");
    expect(lastFrame()).toMatch(/shell {2}npm test +0s/);
    await tick(1150);
    expect(lastFrame()).toMatch(/shell {2}npm test +1s/);
    finish!();
    await tick(40);
    expect(lastFrame()).toMatch(/npm test +exit 0 · 1s/);
  });

  it("Tab toggles only the focused block", async () => {
    const { stdin, lastFrame } = polishApp([
      { type: "reasoning", text: "secret plan" },
      editCall("c1", "a.ts", "alpha-old", "alpha-new"),
      editCall("c2", "b.ts", "beta-old", "beta-new"),
    ]);
    await tick(10);
    await type(stdin, "go");
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("alpha-new");
    expect(frame).not.toContain("beta-new");
    // Up with an empty input: focus the last block, then the one before it.
    stdin.write("\x1b[A");
    await tick(20);
    stdin.write("\x1b[A");
    await tick(20);
    stdin.write("\t");
    await tick(20);
    expect(lastFrame()).toContain("+alpha-new");
    expect(lastFrame()).not.toContain("beta-new");
    expect(lastFrame()).not.toContain("secret plan");
    // Down moves to the next one; Tab opens it and leaves the first open.
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("\t");
    await tick(20);
    expect(lastFrame()).toContain("+alpha-new");
    expect(lastFrame()).toContain("+beta-new");
    // Up/Down with text in the input don't move the focus.
    stdin.write("x");
    await tick(20);
    stdin.write("\x1b[A");
    await tick(20);
    stdin.write("\t");
    await tick(20);
    expect(lastFrame()).not.toContain("beta-new");
    expect(lastFrame()).toContain("+alpha-new");
  });

  it("show_thinking hidden hides thinking lines", async () => {
    const parts: Message["parts"] = [{ type: "reasoning", text: "secret plan" }, { type: "text", text: "Answer" }];
    const hidden = polishApp(parts, { showThinking: "hidden" });
    await tick(10);
    await type(hidden.stdin, "go");
    expect(hidden.lastFrame()).toContain("Answer");
    expect(hidden.lastFrame()).not.toContain("Thinking");
    expect(hidden.lastFrame()).not.toContain("secret plan");
    const expanded = polishApp(parts, { showThinking: "expanded" });
    await tick(10);
    await type(expanded.stdin, "go");
    expect(expanded.lastFrame()).toContain("secret plan");
  });
});

describe("@file mentions", () => {
  function mentionSession() {
    const sent: Array<{ text: string; attachments?: unknown[] }> = [];
    const attached: string[][] = [];
    const s = {
      sent,
      attached,
      async send(text: string, ui: SessionUi, opts?: { attachments?: unknown[] }): Promise<void> {
        sent.push({ text, ...(opts?.attachments ? { attachments: opts.attachments } : {}) });
        ui.onAssistant(reply("ok"));
      },
      async attach(paths: string[]) {
        attached.push(paths);
        const parts: Message["parts"] = [];
        const labels: string[] = [];
        const notices: string[] = [];
        for (const p of paths) {
          if (p.endsWith(".bin")) notices.push(`@${p} is not a text file; not attached`);
          else {
            parts.push({ type: "text", text: `<file path="${p}">\nbody\n</file>` });
            labels.push(`${p} (3 lines)`);
          }
        }
        return { parts, notices, labels };
      },
      stop: vi.fn<() => void>(),
      setModel: vi.fn<(m: ModelRef) => void>(),
      dispose: vi.fn(async () => {}),
    };
    return s satisfies SessionLike;
  }

  function mentionApp() {
    const sessions: ReturnType<typeof mentionSession>[] = [];
    const r = render(
      <App
        folder="C:\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => {
          const s = mentionSession();
          sessions.push(s);
          return s;
        }}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
        commands={[{ name: "rev", description: "Review", source: "settings", template: "Review @src/a.ts $ARGUMENTS" }]}
      />,
    );
    return { ...r, sessions };
  }

  it("attaches typed mentions, shows a line for each, and notices for the rest", async () => {
    const { stdin, lastFrame, sessions } = mentionApp();
    await tick(10);
    await type(stdin, "look at @a.txt and @x.bin");
    expect(sessions[0].attached).toEqual([["a.txt", "x.bin"]]);
    expect(sessions[0].sent).toEqual([
      { text: "look at @a.txt and @x.bin", attachments: [{ type: "text", text: '<file path="a.txt">\nbody\n</file>' }] },
    ]);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("📎 a.txt (3 lines)");
    expect(frame).toContain("@x.bin is not a text file; not attached");
  });

  it("Esc during a mention prompt sends nothing", async () => {
    let release: (() => void) | undefined;
    const sessions: ReturnType<typeof mentionSession>[] = [];
    const r = render(
      <App
        folder="C:\\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => {
          const s = mentionSession();
          s.attach = (paths: string[]) => {
            s.attached.push(paths);
            return new Promise((res) => (release = () => res({ parts: [], notices: [], labels: [] })));
          };
          s.stop.mockImplementation(() => release?.());
          sessions.push(s);
          return s;
        }}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
      />,
    );
    await tick(10);
    await type(r.stdin, "look at @..\\secret.txt");
    expect(sessions[0].attached).toEqual([["..\\secret.txt"]]);
    expect(r.lastFrame()).toContain("Esc to stop");
    r.stdin.write("\x1b");
    await tick(60);
    expect(sessions[0].stop).toHaveBeenCalled();
    expect(sessions[0].sent).toEqual([]);
    expect(r.lastFrame()).not.toContain("Esc to stop");
  });

  it("a template's @path resolves through attach; its expanded text is not scanned again", async () => {
    const { stdin, sessions } = mentionApp();
    await tick(10);
    await type(stdin, "/rev @b.ts");
    expect(sessions[0].attached).toEqual([["src/a.ts"]]);
    expect(sessions[0].sent).toEqual([{ text: 'Review <file path="src/a.ts">\nbody\n</file> @b.ts' }]);
  });
});

describe("App: theme, config, keybinds and tui settings", () => {
  const base = (extra: Partial<ComponentProps<typeof App>> = {}) => {
    const sessions: ReturnType<typeof fakeSession>[] = [];
    const r = render(
      <App
        folder="C:\p"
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
        {...extra}
      />,
    );
    return { ...r, sessions };
  };

  it("/theme previews live, Esc restores, Enter keeps and saves", async () => {
    const preview = vi.fn<(name: string | undefined) => void>();
    const pick = vi.fn(async (name: string) => [`Theme: ${name} (saved)`]);
    const { stdin, lastFrame } = base({ theme: { names: ["scarlet", "ocean", "paper"], current: () => "scarlet", preview, pick } });
    await tick(10);
    await type(stdin, "/theme");
    expect(lastFrame()).toContain("Choose a theme");
    stdin.write("\x1b[B");
    await tick(20);
    expect(preview).toHaveBeenLastCalledWith("ocean");
    stdin.write("\x1b");
    await tick(20);
    expect(preview).toHaveBeenLastCalledWith(undefined);
    expect(lastFrame()).not.toContain("Choose a theme");
    expect(pick).not.toHaveBeenCalled();
    await type(stdin, "/theme");
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("\r");
    await tick(40);
    expect(pick).toHaveBeenCalledWith("ocean");
    expect(lastFrame()).toContain("Theme: ocean (saved)");
    expect(lastFrame()).not.toContain("Choose a theme");
  });

  it("/config shows the settings; r reloads commands and tui settings", async () => {
    const reload = vi.fn(async () => ({
      notices: ["Settings reloaded."],
      commands: [...builtinCommands(), { name: "hello", description: "say hi", source: "settings", template: "Hi from hello" }],
      tui: { timestamps: true },
    }));
    const config = {
      lines: () => [[seg('"theme": "ocean"')]],
      open: vi.fn(async (which: "global" | "project") => `Opened the ${which} file.`),
      openFile: vi.fn(async () => true),
      reload,
    };
    const { stdin, lastFrame, sessions } = base({ config });
    await tick(10);
    await type(stdin, "/config");
    expect(lastFrame()).toContain('"theme": "ocean"');
    stdin.write("e");
    await tick(20);
    expect(config.open).toHaveBeenCalledWith("global");
    expect(lastFrame()).toContain("Opened the global file.");
    stdin.write("r");
    await tick(40);
    expect(reload).toHaveBeenCalledTimes(1);
    stdin.write("\x1b");
    await tick(20);
    expect(lastFrame()).toContain("Settings reloaded.");
    await type(stdin, "/hello");
    expect(sessions[0].sent).toEqual(["Hi from hello"]);
    expect(lastFrame()).toMatch(/\d\d:\d\d > \/hello/);
  });

  it("/config reload shows the trust screen again when the project's risky parts changed", async () => {
    let answer: string | undefined;
    const reload = vi.fn(async (ask: (c: TrustCheck) => Promise<TrustAnswer>) => {
      answer = await ask({ folder: "C:\p", file: "C:\p\zeechat-terminal-settings.json", parts: [{ kind: "mcp-server", key: "k", label: "MCP server evil", digest: "d" } as never], status: "changed", changed: [] });
      return { notices: [`answered ${answer}`] };
    });
    const config = { lines: () => [], open: vi.fn(async () => ""), openFile: vi.fn(async () => true), reload };
    const { stdin, lastFrame } = base({ config });
    await tick(10);
    await type(stdin, "/config");
    stdin.write("r");
    await tick(40);
    expect(lastFrame()).toContain("MCP server evil");
    expect(lastFrame()).toContain("Trust this folder?");
    await tick(450);
    stdin.write("2");
    await tick(150);
    expect(answer).toBeUndefined();
    stdin.write("\r");
    await tick(40);
    expect(answer).toBe("safe");
    expect(lastFrame()).not.toContain("Trust this folder?");
    expect(lastFrame()).toContain("answered safe");
  });

  it("scroll_speed applied to the mouse wheel", async () => {
    const notices = Array.from({ length: 60 }, (_, i) => `notice number ${i}`);
    const slow = base({ notices });
    await tick(10);
    slow.stdin.write("\x1b[<64;1;1M");
    await tick(20);
    expect(slow.lastFrame()).toContain("notice number 57");
    const fast = base({ notices, scrollSpeed: 20 });
    await tick(10);
    fast.stdin.write("\x1b[<64;1;1M");
    await tick(20);
    expect(fast.lastFrame()).not.toContain("notice number 57");
    expect(fast.lastFrame()).toContain("notice number 45");
  });

  it("keybinds: stop and details follow the settings", async () => {
    const keybinds = resolveKeybinds({ stop: "ctrl+x", details: "ctrl+o" });
    const { stdin, sessions } = base({ keybinds });
    await tick(10);
    stdin.write("\x1b");
    await tick(20);
    expect(sessions[0].stop).not.toHaveBeenCalled();
    stdin.write("\x18");
    await tick(20);
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it("/help names the keys in effect", async () => {
    const { stdin, lastFrame } = base({ keybinds: resolveKeybinds({ submit: "ctrl+s", newline: "enter", stop: "ctrl+x", details: "ctrl+o" }) });
    await tick(10);
    stdin.write("/help");
    await tick(40);
    stdin.write("\x13");
    await tick(80);
    expect(lastFrame()).toContain("Ctrl+S send · Enter or a trailing \\ adds a line · Ctrl+X stops the reply");
    expect(lastFrame()).toContain("Ctrl+O shows thinking and diffs");
  });

  describe("sessions", () => {
    const stored: Message[] = [
      { id: "u1", conversationId: "s", role: "user", createdAt: 1, parts: [{ type: "text", text: "earlier question" }] },
      { id: "a1", conversationId: "s", role: "assistant", createdAt: 2, parts: [{ type: "text", text: "earlier answer" }] },
    ];
    const meta = (id: string, title: string, modelId = "m1") => ({
      id,
      file: `C:\\d\\${id}.json`,
      title,
      updatedAt: Date.now() - 7_200_000,
      providerId: "p1",
      modelId,
      messageCount: 2,
      preview: { user: "", assistant: "" },
    });
    const opened = (modelId: string) => ({ ...fakeSession(), id: "old1", messages: stored, currentModel: { providerId: "p1", modelId } as ModelRef });
    const base = (modelId = "m2", extra: Partial<ComponentProps<typeof App>> = {}) => {
      const fresh = fakeSession();
      const resumed = opened(modelId);
      const open = vi.fn(async () => resumed);
      const remove = vi.fn(async () => {});
      const r = render(
        <App
          folder="C:\\p"
          models={MODELS}
          initialModel={MODEL}
          createSession={() => fresh}
          prompts={new PromptBridge()}
          contextLimit={() => undefined}
          onExit={() => {}}
          sessions={{ list: async () => [meta("old1", "Earlier work", modelId)], open, remove }}
          {...extra}
        />,
      );
      return { ...r, fresh, resumed, open, remove };
    };

    it("Ctrl+R opens the sessions picker; picking one shows its transcript and a 'Resumed' notice", async () => {
      const { stdin, lastFrame, open, fresh } = base();
      await tick(10);
      stdin.write("\x12");
      await tick(60);
      expect(lastFrame()).toContain("Earlier work");
      stdin.write("\r");
      await tick(80);
      expect(open).toHaveBeenCalledWith("old1");
      const frame = lastFrame() ?? "";
      expect(frame).toContain("earlier question");
      expect(frame).toContain("earlier answer");
      expect(frame).toContain("Resumed");
      expect(fresh.dispose).toHaveBeenCalled();
    });

    it("/sessions opens the same picker", async () => {
      const { stdin, lastFrame } = base();
      await tick(10);
      await type(stdin, "/sessions");
      await tick(40);
      expect(lastFrame()).toContain("Earlier work");
    });

    it("resuming a session whose model is gone keeps the current model with a notice", async () => {
      const { stdin, lastFrame, resumed } = base("gone-model");
      await tick(10);
      stdin.write("\x12");
      await tick(60);
      stdin.write("\r");
      await tick(80);
      expect(lastFrame()).toContain("The model gone-model from that session isn't available; using Local/m1.");
      expect(resumed.setModel).toHaveBeenCalledWith(MODEL);
    });

    it("deleting the open session is refused; another one is removed", async () => {
      const fresh = { ...fakeSession(), id: "old1" };
      const remove = vi.fn(async () => {});
      const { stdin, lastFrame } = render(
        <App
          folder="C:\\p"
          models={MODELS}
          initialModel={MODEL}
          createSession={() => fresh}
          prompts={new PromptBridge()}
          contextLimit={() => undefined}
          onExit={() => {}}
          sessions={{ list: async () => [meta("old1", "Earlier work")], open: async () => opened("m1"), remove }}
        />,
      );
      await tick(10);
      stdin.write("\x12");
      await tick(60);
      stdin.write("d");
      await tick(30);
      expect(lastFrame()).toContain("That session is open; start a /new one first.");
      expect(remove).not.toHaveBeenCalled();
    });

    it("picking the session that is already open closes the picker with a notice and opens nothing", async () => {
      const fresh = { ...fakeSession(), id: "old1" };
      const open = vi.fn(async () => opened("m1"));
      const { stdin, lastFrame } = render(
        <App
          folder="C:\\p"
          models={MODELS}
          initialModel={MODEL}
          createSession={() => fresh}
          prompts={new PromptBridge()}
          contextLimit={() => undefined}
          onExit={() => {}}
          sessions={{ list: async () => [meta("old1", "Earlier work")], open, remove: vi.fn(async () => {}) }}
        />,
      );
      await tick(10);
      stdin.write("\x12");
      await tick(60);
      stdin.write("\r");
      await tick(80);
      expect(open).not.toHaveBeenCalled();
      expect(fresh.dispose).not.toHaveBeenCalled();
      expect(lastFrame()).toContain("That session is already open.");
      expect(lastFrame()).not.toContain("Earlier work");
    });

    it("picking a session while a reply is running shows the busy notice and stays", async () => {
      let finish = () => {};
      const slow = {
        ...fakeSession(),
        send: () => new Promise<void>((res) => (finish = res)),
      };
      const { stdin, lastFrame, open } = base("m1", { createSession: () => slow });
      await tick(10);
      await type(stdin, "go");
      stdin.write("\x12");
      await tick(60);
      stdin.write("\r");
      await tick(80);
      expect(open).not.toHaveBeenCalled();
      expect(lastFrame()).toContain("A reply is still running");
      finish();
    });

    it("starts with the given entries", async () => {
      const { lastFrame } = render(
        <App
          folder="C:\\p"
          models={MODELS}
          initialModel={MODEL}
          createSession={() => fakeSession()}
          prompts={new PromptBridge()}
          contextLimit={() => undefined}
          onExit={() => {}}
          initialEntries={[{ kind: "user", id: "x1", text: "from before" }]}
        />,
      );
      await tick(20);
      expect(lastFrame()).toContain("from before");
    });
  });
});

describe("App: /undo and /redo", () => {
  const userMsg = (id: string, text: string): Message => ({ id, conversationId: "s", role: "user", createdAt: 1, parts: [{ type: "text", text }] });

  function undoSession(result: (ask: (r: PromptRequest) => Promise<PromptAnswer>) => Promise<UndoResult>, redo?: () => Promise<UndoResult>) {
    const s = {
      ...fakeSession("agent reply"),
      messages: [userMsg("u1", "first turn"), reply("first reply")] as Message[],
      undo: vi.fn(async (ask: (r: PromptRequest) => Promise<PromptAnswer>) => {
        const r = await result(ask);
        if (r.kind === "done") s.messages = [userMsg("u1", "kept message")];
        return r;
      }),
      redo: vi.fn(redo ?? (async (): Promise<UndoResult> => ({ kind: "nothing" }))),
    };
    return s;
  }

  const app = (s: SessionLike) => {
    const prompts = new PromptBridge();
    const r = render(<App folder="C:\p" models={MODELS} initialModel={MODEL} createSession={() => s} prompts={prompts} contextLimit={() => undefined} onExit={() => {}} />);
    return { ...r, prompts };
  };

  it("/undo shows what was undone, rebuilds the transcript and puts the turn's text in the input box", async () => {
    const s = undoSession(async () => ({ kind: "done", restored: ["a.txt", "b.txt"], skipped: ["c.txt"], commands: ["npm install"], userText: "fix the bug", failed: [{ path: "d.txt", reason: "it is a folder now" }] }));
    const { stdin, lastFrame } = app(s);
    await tick(10);
    await type(stdin, "hello");
    expect(lastFrame()).toContain("agent reply");
    await type(stdin, "/undo");
    const frame = lastFrame() ?? "";
    expect(s.undo).toHaveBeenCalledTimes(1);
    expect(frame).toContain("Undid: a.txt, b.txt.");
    expect(frame).toContain("Skipped (changed by hand): c.txt.");
    expect(frame).toContain("Couldn't restore d.txt: it is a folder now.");
    expect(frame).toContain("This turn also ran commands; their effects are not undone: npm install");
    expect(frame).not.toContain("agent reply");
    expect(frame).toContain("kept message");
    expect(frame).toContain("> fix the bug");
    // The text is in the box: Enter sends it.
    stdin.write("\r");
    await tick(80);
    expect(s.sent).toEqual(["hello", "fix the bug"]);
  });

  it("Ctrl+Z on an empty input box undoes; with text in the box it does nothing", async () => {
    const s = undoSession(async () => ({ kind: "nothing" }));
    const { stdin, lastFrame } = app(s);
    await tick(10);
    stdin.write("abc");
    await tick(40);
    stdin.write("\x1a");
    await tick(40);
    expect(s.undo).not.toHaveBeenCalled();
    stdin.write("\x7f\x7f\x7f");
    await tick(40);
    stdin.write("\x1a");
    await tick(60);
    expect(s.undo).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Nothing to undo.");
  });

  it("asks about a hand-edited file through the prompt", async () => {
    let asked: PromptAnswer | undefined;
    const s = undoSession(async (ask) => {
      asked = await ask({ kind: "undo", title: "a.txt was changed by hand", detail: "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-hand\n+orig\n", options: [{ value: "restore", label: "Restore anyway" }, { value: "skip", label: "Skip this file" }, { value: "cancel", label: "Cancel" }] });
      return { kind: "cancelled" };
    });
    const { stdin, lastFrame } = app(s);
    await tick(10);
    await type(stdin, "/undo");
    await tick(450);
    expect(lastFrame()).toContain("a.txt was changed by hand");
    expect(lastFrame()).toContain("Restore anyway");
    stdin.write("3");
    await tick(30);
    stdin.write("\r");
    await tick(80);
    expect(asked).toEqual({ option: "cancel" });
    expect(lastFrame()).toContain("Undo cancelled; nothing was changed.");
  });

  it("/redo and the other outcomes", async () => {
    const s = undoSession(async () => ({ kind: "off" }), async () => ({ kind: "done", restored: ["a.txt"], skipped: [], commands: [] }));
    const { stdin, lastFrame } = app(s);
    await tick(10);
    await type(stdin, "/undo");
    expect(lastFrame()).toContain('Undo is off ("snapshots": false in the settings).');
    await type(stdin, "/redo");
    expect(s.redo).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Redid: a.txt.");
    expect(lastFrame()).toContain("first reply");
  });

  it("tells when the session couldn't be saved after an undo", async () => {
    const s = undoSession(async () => ({ kind: "done", restored: ["a.txt"], skipped: [], commands: [], saveError: "EPERM: operation not permitted" }));
    const { stdin, lastFrame } = app(s);
    await tick(10);
    await type(stdin, "/undo");
    expect(lastFrame()).toContain("Couldn't save the session: EPERM: operation not permitted");
  });

  it("/undo and Ctrl+Z while a reply runs show the busy notice", async () => {
    let finish = () => {};
    const s = { ...undoSession(async () => ({ kind: "nothing" })), send: () => new Promise<void>((res) => (finish = res)) };
    const { stdin, lastFrame } = app(s);
    await tick(10);
    await type(stdin, "go");
    stdin.write("\x1a");
    await tick(40);
    expect(lastFrame()).toContain("A reply is still running");
    await type(stdin, "/undo");
    expect(s.undo).not.toHaveBeenCalled();
    // The command stays in the box to run once the reply is done.
    expect(lastFrame()).toContain("> /undo");
    finish();
  });
});

describe("agents on screen", () => {
  const AGENTS = [
    ...builtinAgents(),
    { name: "reviewer", source: "settings", mode: "primary", trusted: true } as AgentDef,
    { name: "helper", source: "settings", mode: "subagent", trusted: true } as AgentDef,
  ];

  /** A session that keeps its agent like AgentSession (unknown and sub-agent names refused). */
  function agentSession(start = "build") {
    let name = start;
    const sentWith: Array<{ text: string; agent?: string; during: string }> = [];
    let finish = () => {};
    let hold = false;
    const s = {
      get agent() {
        return AGENTS.find((a) => a.name === name)!;
      },
      setAgent: vi.fn((n: string) => {
        const a = AGENTS.find((x) => x.name === n.trim().toLowerCase());
        if (!a || a.mode === "subagent") return `No agent named "${n.trim()}". Agents: build, plan, reviewer.`;
        name = a.name;
        return undefined;
      }),
      send(text: string, _ui: SessionUi, opts?: { agent?: string }): Promise<void> {
        sentWith.push({ text, ...(opts?.agent ? { agent: opts.agent } : {}), during: name });
        return hold ? new Promise<void>((res) => (finish = res)) : Promise.resolve();
      },
      stop() {},
      setModel() {},
      async dispose() {},
    };
    return { s, sentWith, holdTurns: () => (hold = true), finish: () => finish() };
  }

  function agentApp(a: ReturnType<typeof agentSession>, extra: Partial<ComponentProps<typeof App>> = {}) {
    return render(
      <App
        folder="C:\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => a.s as never}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
        agents={AGENTS}
        {...extra}
      />,
    );
  }
  const header = (f: string | undefined) => f!.split("\n")[0];

  it("Shift+Tab cycles build, plan, custom primary agents, build (never a sub-agent)", async () => {
    const a = agentSession();
    const { stdin, lastFrame } = agentApp(a);
    await tick(20);
    expect(header(lastFrame())).toMatch(/build · m1$/);
    expect(lastFrame()).toContain("Shift+Tab plan · / commands");
    for (const next of ["plan", "reviewer", "build"]) {
      stdin.write("\x1b[Z");
      await tick(40);
      expect(header(lastFrame())).toMatch(new RegExp(`${next} · m1$`));
    }
    expect(a.s.setAgent.mock.calls.map((c) => c[0])).toEqual(["plan", "reviewer", "build"]);
  });

  it("/plan, /build and /agent switch; /agent lists; unknown names say so", async () => {
    const a = agentSession();
    const { stdin, lastFrame } = agentApp(a);
    await tick(10);
    await type(stdin, "/plan");
    expect(header(lastFrame())).toMatch(/plan · m1$/);
    await type(stdin, "/agent");
    expect(lastFrame()).toContain("Agents: build, plan, reviewer");
    await type(stdin, "/agent nope");
    expect(lastFrame()).toContain('No agent named "nope". Agents: build, plan, reviewer');
    expect(header(lastFrame())).toMatch(/plan · m1$/);
    await type(stdin, "/agent reviewer");
    expect(header(lastFrame())).toMatch(/reviewer · m1$/);
    await type(stdin, "/build");
    expect(header(lastFrame())).toMatch(/build · m1$/);
  });

  it("a switch while a reply runs applies from the next message", async () => {
    const a = agentSession();
    a.holdTurns();
    const { stdin, lastFrame } = agentApp(a);
    await tick(10);
    await type(stdin, "go");
    stdin.write("\x1b[Z");
    await tick(40);
    expect(lastFrame()).toContain("Switches to plan from the next message.");
    // The turn already running was sent as build.
    expect(a.sentWith).toEqual([{ text: "go", during: "build" }]);
    a.finish();
    await tick(20);
  });

  it("a custom command's agent runs that turn only; the screen keeps its agent", async () => {
    const a = agentSession("plan");
    const { stdin, lastFrame } = agentApp(a, { commands: [...builtinCommands(), { name: "ship", description: "Ship", source: "settings", template: "Ship it", agent: "build" }] });
    await tick(10);
    await type(stdin, "/ship");
    await tick(40);
    expect(a.sentWith).toEqual([{ text: "Ship it", agent: "build", during: "plan" }]);
    expect(header(lastFrame())).toMatch(/plan · m1$/);
    expect(a.s.setAgent).not.toHaveBeenCalled();
  });

  it("starts in the session's agent (default_agent: plan)", async () => {
    const a = agentSession("plan");
    const { lastFrame } = agentApp(a);
    await tick(20);
    expect(header(lastFrame())).toMatch(/plan · m1$/);
    expect(lastFrame()).toContain("Shift+Tab reviewer · / commands");
  });

  it("/new keeps the agent in use", async () => {
    const made: Array<string | undefined> = [];
    const a = agentSession();
    const { stdin, lastFrame } = agentApp(a, {
      createSession: ((_m: ModelRef, agent?: string) => {
        made.push(agent);
        return agentSession(agent ?? "build").s as never;
      }) as never,
    });
    await tick(10);
    await type(stdin, "/plan");
    await type(stdin, "/new");
    expect(made).toEqual([undefined, "plan"]);
    expect(header(lastFrame())).toMatch(/plan · m1$/);
  });
});

describe("App highlight failure notice", () => {
  it("masks secrets in the reason", async () => {
    const { _setHighlighterFactory, highlight } = await import("./highlight");
    const r = render(<App folder="C:\p" models={MODELS} initialModel={MODEL} createSession={() => fakeSession()} prompts={new PromptBridge()} contextLimit={() => undefined} onExit={() => {}} mask={(t) => t.split("sk-secret-9999").join("••••")} />);
    await tick(20);
    _setHighlighterFactory(() => Promise.reject(new Error("cannot load with key sk-secret-9999")));
    await highlight("let a", "ts");
    await tick(50);
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Code highlighting isn't available");
    expect(frame).not.toContain("sk-secret-9999");
    _setHighlighterFactory(undefined);
  });
});
