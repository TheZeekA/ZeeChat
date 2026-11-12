// `/mcp` on the full screen: opens the view; a change leaves its notice in the transcript.

import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { ModelRef } from "../config/state";
import { App, type ModelChoice } from "./App";
import { MCP_CHANGE_NOTICE, type McpManager } from "./McpView";
import { PromptBridge } from "./promptBridge";
import { tick } from "./testkit";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [{ ref: MODEL, label: "m1", provider: "Local" }];

function setup(withMcp = true) {
  const status = { name: "files", origin: "settings" as const, state: "running" as const, tools: 2, command: "npx files" };
  const mcp: McpManager = {
    list: () => [status],
    subscribe: () => () => {},
    start: vi.fn(async () => status),
    stop: vi.fn(async () => status),
    restart: vi.fn(async () => status),
    remove: vi.fn(async () => {}),
  };
  const session = { agent: { name: "build" }, async send() {}, stop: vi.fn(), setModel: vi.fn(), dispose: vi.fn(async () => {}) };
  const r = render(
    <App
      folder="G:\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => session}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      {...(withMcp ? { mcp } : {})}
    />,
  );
  return { ...r, mcp };
}

async function line(stdin: { write(s: string): void }, text: string) {
  stdin.write(text);
  await tick(40);
  stdin.write("\r");
  await tick(80);
}

describe("/mcp on the screen", () => {
  it("opens the view", async () => {
    const { stdin, lastFrame } = setup();
    await tick(20);
    await line(stdin, "/mcp");
    expect(lastFrame()).toContain("MCP servers");
    expect(lastFrame()).toMatch(/files\s+settings\s+running/);
  });

  it("restart then Esc leaves the notice in the transcript", async () => {
    const { stdin, lastFrame, mcp } = setup();
    await tick(20);
    await line(stdin, "/mcp");
    stdin.write("r");
    await tick(60);
    expect(mcp.restart).toHaveBeenCalledWith("files");
    stdin.write("\x1b");
    await tick(80);
    expect(lastFrame()).not.toContain("MCP servers");
    expect(lastFrame()).toContain(MCP_CHANGE_NOTICE);
  });

  it("says so when MCP isn't available", async () => {
    const { stdin, lastFrame } = setup(false);
    await tick(20);
    await line(stdin, "/mcp");
    expect(lastFrame()).toContain("aren't available");
  });
});

describe("/mcp → b: the registry browser", () => {
  it("opens over /mcp and Esc goes back to /mcp", async () => {
    const status = { name: "files", origin: "settings" as const, state: "running" as const, tools: 2, command: "npx files" };
    const mcp: McpManager = { list: () => [status], subscribe: () => () => {}, start: vi.fn(), stop: vi.fn(), restart: vi.fn(), remove: vi.fn() };
    const search = vi.fn(async () => ({ entries: [] }));
    const installer = vi.fn(() => ({ findRunner: () => undefined, canInstallRunner: true, installRunner: vi.fn(), nameFor: () => "x", install: vi.fn() }));
    const session = { agent: { name: "build" }, async send() {}, stop: vi.fn(), setModel: vi.fn(), dispose: vi.fn(async () => {}) };
    const { stdin, lastFrame } = render(
      <App
        folder="G:\p"
        models={MODELS}
        initialModel={MODEL}
        createSession={() => session}
        prompts={new PromptBridge()}
        contextLimit={() => undefined}
        onExit={() => {}}
        mcp={mcp}
        mcpRegistry={{ registry: { search }, installer }}
      />,
    );
    await tick(20);
    await line(stdin, "/mcp");
    stdin.write("b");
    await tick(60);
    expect(lastFrame()).toContain("MCP Registry");
    expect(search).toHaveBeenCalledWith("", undefined);
    expect(installer).toHaveBeenCalledTimes(1);
    stdin.write("\x1b");
    await tick(80);
    expect(lastFrame()).toContain("MCP servers");
  });
});
