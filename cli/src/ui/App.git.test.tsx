// `/git` on the full screen: the panel opens, actions run through the session's shell tool (each
// asked about there) or send a prompt, and the plan agent can't change anything.

import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { SessionUi } from "../agent/session";
import type { ModelRef } from "../config/state";
import type { GitPanelInfo } from "../git/info";
import { App, type GitControl, type ModelChoice } from "./App";
import { PromptBridge } from "./promptBridge";
import { tick } from "./testkit";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [{ ref: MODEL, label: "m1", provider: "Local" }];

const INFO: GitPanelInfo = {
  kind: "repo",
  top: "G:\\p",
  branch: "main",
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  remotes: [{ name: "origin", url: "https://github.com/o/r" }],
  changes: { staged: 0, unstaged: 2, untracked: 0 },
  lastCommit: { hash7: "abcdef1", subject: "first", age: "1d ago" },
  user: { name: "Me", email: "me@x.io", scope: "global" },
};

function setup(agent = "build", info: GitPanelInfo = INFO) {
  const sent: string[] = [];
  const shell: string[] = [];
  const session = {
    agent: { name: agent },
    async send(text: string, ui: SessionUi) {
      sent.push(text);
      ui.onAssistant({ id: "a1", conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text: "ok" }] });
    },
    runShell: vi.fn(async (c: string) => {
      shell.push(c);
      return "Exit code: 0\ndone https://zee:tok-SECRET-1@github.com";
    }),
    stop: vi.fn(),
    setModel: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const git: GitControl = {
    info: vi.fn(async () => info),
    check: vi.fn(async () => ({ kind: "connected" as const, text: "Connected to origin (github.com)" })),
    hasCredentialManager: vi.fn(async () => true),
  };
  const r = render(
    <App
      folder="G:\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => session}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      git={git}
      mask={(t) => t.split("tok-SECRET-1").join("••••")}
    />,
  );
  return { ...r, sent, shell, git };
}

async function line(stdin: { write(s: string): void }, text: string) {
  stdin.write(text);
  await tick(40);
  stdin.write("\r");
  await tick(80);
}

describe("/git on the screen", () => {
  it("opens the panel with the rows", async () => {
    const { stdin, lastFrame } = setup();
    await tick(20);
    await line(stdin, "/git");
    expect(lastFrame()).toMatch(/Branch\s+main/);
    expect(lastFrame()).toContain("c commit");
  });

  it("p pushes through the session's shell tool, shown as a tool line (masked)", async () => {
    const { stdin, lastFrame, shell } = setup();
    await tick(20);
    await line(stdin, "/git");
    stdin.write("p");
    await tick(120);
    expect(shell).toEqual(["git push"]);
    expect(lastFrame()).not.toContain("tok-SECRET-1");
  });

  it("c sends the commit prompt shown as /git commit", async () => {
    const { stdin, lastFrame, sent } = setup();
    await tick(20);
    await line(stdin, "/git");
    stdin.write("c");
    await tick(120);
    expect(sent[0]).toContain("Conventional Commits");
    expect(lastFrame()).toContain("/git commit");
  });

  it("the plan agent: changing keys are refused, k checks the connection", async () => {
    const { stdin, lastFrame, shell, git } = setup("plan");
    await tick(20);
    await line(stdin, "/git");
    stdin.write("p");
    await tick(60);
    expect(shell).toEqual([]);
    expect(lastFrame()).toContain("Switch to build to change the repository (Shift+Tab).");
    stdin.write("k");
    await tick(120);
    expect(git.check).toHaveBeenCalled();
    expect(lastFrame()).toContain("Connected to origin (github.com)");
  });

  it("i starts a repository, then offers the .gitignore", async () => {
    const { stdin, lastFrame, shell, sent } = setup("build", { kind: "none", folder: "G:\\p" });
    await tick(20);
    await line(stdin, "/git");
    stdin.write("i");
    await tick(150);
    expect(shell).toEqual(["git init"]);
    expect(lastFrame()).toContain("write a .gitignore");
    stdin.write("y");
    await tick(120);
    expect(sent[0]).toContain(".gitignore");
  });
});
