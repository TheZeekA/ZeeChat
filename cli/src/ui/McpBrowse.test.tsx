import { readFileSync } from "node:fs";
import path from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { InstallPlan, InstallResult } from "../mcp/install";
import { RegistryClient, type RegistryFetch } from "../mcp/registry";
import { McpBrowse, type McpInstallerLike } from "./McpBrowse";
import { MCP_CHANGE_NOTICE } from "./McpView";
import { tick } from "./testkit";

const fixture = (name: string) => readFileSync(path.join(__dirname, "..", "mcp", "fixtures", name), "utf8");
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const ENTER = "\r";
const ESC = "\x1b";

function registry(name = "registry-odd.json") {
  const fetch: RegistryFetch = vi.fn(async () => ({ status: 200, text: fixture(name) }));
  return { client: new RegistryClient({ fetch }), fetch };
}

function installer(over: Partial<McpInstallerLike> = {}): McpInstallerLike & { install: ReturnType<typeof vi.fn> } {
  return {
    findRunner: () => "C:\\node\\npx.cmd",
    canInstallRunner: true,
    installRunner: vi.fn(async () => ({ path: "C:\\node\\npx.cmd", message: "ok" })),
    nameFor: () => "srv",
    install: vi.fn(async (_p: InstallPlan): Promise<InstallResult> => ({ name: "srv", status: { name: "srv", origin: "settings", state: "running", tools: 2, command: "" } })),
    ...over,
  } as McpInstallerLike & { install: ReturnType<typeof vi.fn> };
}

async function openEntry(stdin: { write(s: string): void }, downs: number) {
  await tick(30);
  for (let i = 0; i < downs; i++) {
    stdin.write(DOWN);
    await tick(10);
  }
  stdin.write(ENTER);
  await tick(20);
}

describe("McpBrowse", () => {
  it("lists the registry's servers (cleaned), searching on Enter", async () => {
    const r = registry();
    const { lastFrame, stdin } = render(<McpBrowse registry={r.client} installer={installer()} onClose={() => {}} width={140} />);
    await tick(30);
    const f = lastFrame() ?? "";
    expect(f).toContain("io.example/nothing");
    expect(f).not.toContain("\u001b[31m red");
    expect(f).not.toContain("\u202E");
    stdin.write("ab");
    await tick();
    stdin.write(ENTER);
    await tick();
    expect(lastFrame()).toContain("at least 3");
    stdin.write("c");
    await tick();
    stdin.write(ENTER);
    await tick(30);
    expect(r.fetch).toHaveBeenLastCalledWith(expect.stringContaining("search=abc"));
  });

  it("an entry with no installable package shows the reason and no install key", async () => {
    const { lastFrame, stdin } = render(<McpBrowse registry={registry().client} installer={installer()} onClose={() => {}} width={140} />);
    await openEntry(stdin, 0);
    const f = lastFrame() ?? "";
    expect(f).toContain("Not installable: The registry lists no package to install.");
    expect(f).not.toContain("i install");
  });

  it("install: warning defaults to Cancel; Install → form (masked secret) → installed, notice", async () => {
    const inst = installer();
    const onNotice = vi.fn();
    const { lastFrame, stdin } = render(<McpBrowse registry={registry().client} installer={inst} onClose={() => {}} onNotice={onNotice} width={160} maxRows={12} />);
    await openEntry(stdin, 1);
    expect(lastFrame()).toContain("i install");
    stdin.write("i");
    await tick();
    expect(lastFrame()).toContain("Runs as a program on your PC with your permissions, downloaded from npm by its publisher. Not checked by ZeeChat. Only install servers you trust.");
    expect(lastFrame()).toContain("https://github.com/example/quoted");
    // Enter on the default (Cancel) goes back without installing.
    stdin.write(ENTER);
    await tick();
    expect(lastFrame()).toContain("i install");
    stdin.write("i");
    await tick();
    stdin.write(RIGHT);
    await tick();
    stdin.write(ENTER);
    await tick();
    expect(lastFrame()).toContain("settings");
    // --mode (default read) → root_dir → --log → QUOTED_API_KEY → …
    stdin.write(ENTER);
    await tick();
    stdin.write("C:\\work");
    await tick();
    stdin.write(ENTER);
    await tick();
    stdin.write(ENTER);
    await tick();
    stdin.write("sk-TOPSECRET");
    await tick();
    expect(lastFrame()).not.toContain("sk-TOPSECRET");
    expect(lastFrame()).toContain("•••");
    stdin.write(ENTER);
    await tick();
    stdin.write(ENTER);
    await tick();
    stdin.write(ENTER);
    await tick(30);
    expect(inst.install).toHaveBeenCalledTimes(1);
    const [plan, values] = inst.install.mock.calls[0] as [InstallPlan, Record<string, string>];
    const v = Object.fromEntries(plan.fields.map((f) => [f.label, values[f.key]]));
    expect(v).toMatchObject({ "--mode": "read", root_dir: "C:\\work", QUOTED_API_KEY: "sk-TOPSECRET", QUOTED_REGION: "eu" });
    expect(lastFrame()).toContain("Installed srv");
    expect(onNotice).toHaveBeenCalledWith(MCP_CHANGE_NOTICE);
  });

  it("a required field left empty is refused in the form", async () => {
    const inst = installer();
    const { lastFrame, stdin } = render(<McpBrowse registry={registry().client} installer={inst} onClose={() => {}} width={160} maxRows={12} />);
    await openEntry(stdin, 1);
    stdin.write("i");
    await tick();
    stdin.write(RIGHT);
    await tick();
    stdin.write(ENTER);
    await tick();
    for (let i = 0; i < 6; i++) {
      stdin.write(ENTER);
      await tick(10);
    }
    expect(lastFrame()).toContain("root_dir is required.");
    expect(inst.install).not.toHaveBeenCalled();
  });

  it("a failed start: installed but the masked reason is shown", async () => {
    const inst = installer({
      install: vi.fn(async () => ({ name: "github", status: { name: "github", origin: "settings" as const, state: "failed" as const, reason: "Missing secret K; remove and reinstall the server in /mcp, or add the Windows credential zeechat-cli-mcp:github:K", tools: 0, command: "" } })),
    });
    const all = JSON.parse(fixture("registry-search.json")) as { servers: Array<{ server: { name: string } }> };
    const one = JSON.stringify({ servers: all.servers.filter((s) => s.server.name === "com.mcparmory/github"), metadata: {} });
    const client = new RegistryClient({ fetch: async () => ({ status: 200, text: one }) });
    const { lastFrame, stdin } = render(<McpBrowse registry={client} installer={inst} onClose={() => {}} width={160} />);
    await openEntry(stdin, 0);
    stdin.write("i");
    await tick();
    stdin.write(RIGHT);
    await tick();
    stdin.write(ENTER);
    await tick(30);
    expect(lastFrame()).toContain("didn't start");
    expect(lastFrame()).toContain("Missing secret K");
  });

  it("missing npx offers winget (through the installer), then continues to the warning", async () => {
    let found: string | undefined;
    const inst = installer({
      findRunner: () => found,
      installRunner: vi.fn(async () => {
        found = "C:\\node\\npx.cmd";
        return { path: found, message: "ok" };
      }),
    });
    const { lastFrame, stdin } = render(<McpBrowse registry={registry().client} installer={inst} onClose={() => {}} width={160} />);
    await openEntry(stdin, 1);
    stdin.write("i");
    await tick();
    expect(lastFrame()).toContain("npx wasn't found");
    expect(lastFrame()).toContain("winget install OpenJS.NodeJS.LTS");
    stdin.write("w");
    await tick(30);
    expect(inst.installRunner).toHaveBeenCalledWith("npx");
    expect(lastFrame()).toContain("Only install servers you trust.");
  });

  it("Esc steps back, and closes from the list", async () => {
    const onClose = vi.fn();
    const { stdin } = render(<McpBrowse registry={registry().client} installer={installer()} onClose={onClose} width={140} />);
    await openEntry(stdin, 0);
    stdin.write(ESC);
    await tick();
    expect(onClose).not.toHaveBeenCalled();
    stdin.write(ESC);
    await tick();
    expect(onClose).toHaveBeenCalled();
  });

  it("a registry failure shows the message", async () => {
    const client = new RegistryClient({ fetch: async () => ({ status: 500, text: "" }) });
    const { lastFrame } = render(<McpBrowse registry={client} installer={installer()} onClose={() => {}} width={140} />);
    await tick(30);
    expect(lastFrame()).toContain("answered 500");
  });
});

describe("McpBrowse: round 1 review", () => {
  it("the warning shows the whole command and the env values before Install", async () => {
    const { lastFrame, stdin } = render(<McpBrowse registry={registry().client} installer={installer()} onClose={() => {}} width={200} maxRows={12} />);
    await openEntry(stdin, 1);
    stdin.write("i");
    await tick();
    const f = lastFrame() ?? "";
    expect(f).toContain("command  npx -y @example/quoted-mcp@2.1.0 serve --mode <--mode> <root_dir> [--log <--log>]");
    expect(f).toContain("env      QUOTED_FIXED=on");
    expect(f).toContain("env      QUOTED_API_KEY=<secret, asked next>");
  });

  it("while a reply runs, winget waits and says so", async () => {
    const inst = installer({ findRunner: () => undefined, installRunner: vi.fn(() => new Promise<{ path?: string; message: string }>(() => {})) });
    const { lastFrame, stdin, rerender } = render(<McpBrowse registry={registry().client} installer={inst} replyRunning onClose={() => {}} width={160} />);
    await openEntry(stdin, 1);
    stdin.write("i");
    await tick();
    stdin.write("w");
    await tick();
    expect(lastFrame()).toContain("Waiting for the reply to finish");
    rerender(<McpBrowse registry={registry().client} installer={inst} replyRunning={false} onClose={() => {}} width={160} />);
    await tick();
    expect(lastFrame()).toContain("Installing Node.js");
  });
});
