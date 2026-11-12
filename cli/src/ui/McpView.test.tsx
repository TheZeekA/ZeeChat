import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { McpStatus } from "../mcp/control";
import { installWarning } from "../mcp/install";
import { MCP_CHANGE_NOTICE, McpView, type McpManager } from "./McpView";
import { tick } from "./testkit";

const servers: McpStatus[] = [
  { name: "files", origin: "settings", state: "running", tools: 3, command: "npx files" },
  { name: "broken", origin: "settings", state: "failed", reason: "spawn failed\nsecond line", tools: 0, command: "nope" },
  { name: "docs", origin: "desktop", state: "running", tools: 1, command: "docs-server" },
];

function manager(list: McpStatus[] = servers): McpManager & { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; restart: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } {
  const ok = (name: string) => Promise.resolve(list.find((s) => s.name === name)!);
  return {
    list: () => list,
    subscribe: () => () => {},
    start: vi.fn(ok),
    stop: vi.fn(ok),
    restart: vi.fn(ok),
    remove: vi.fn(() => Promise.resolve()),
  };
}
const DOWN = "\x1b[B";

describe("McpView", () => {
  it("lists name, origin, state and tool count; reason on the selected row", async () => {
    const { lastFrame, stdin } = render(<McpView control={manager()} width={100} />);
    const f = lastFrame() ?? "";
    expect(f).toMatch(/files\s+settings\s+running\s+3 tools/);
    expect(f).toMatch(/docs\s+desktop\s+running\s+1 tool\b/);
    expect(f).not.toContain("spawn failed");
    stdin.write(DOWN);
    await tick();
    expect(lastFrame()).toContain("spawn failed");
    expect(lastFrame()).not.toContain("second line");
  });

  it("says when there are none; hides browse unless given", () => {
    const f = render(<McpView control={manager([])} width={100} />).lastFrame() ?? "";
    expect(f).toContain("No MCP servers");
    expect(f).not.toContain("b browse");
    expect(render(<McpView control={manager()} browse={() => {}} width={140} />).lastFrame()).toContain("b browse");
  });

  it("b calls browse", async () => {
    const browse = vi.fn();
    const { stdin } = render(<McpView control={manager()} browse={browse} width={100} />);
    await tick(10);
    stdin.write("b");
    await tick();
    expect(browse).toHaveBeenCalled();
  });

  it("r restarts and shows the next /new notice", async () => {
    const c = manager();
    const { stdin, lastFrame } = render(<McpView control={c} width={140} />);
    await tick(10);
    stdin.write("r");
    await tick();
    expect(c.restart).toHaveBeenCalledWith("files");
    expect(lastFrame()).toContain(MCP_CHANGE_NOTICE);
  });

  it("s stops a running server and starts a failed one", async () => {
    const c = manager();
    const { stdin } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("s");
    await tick();
    expect(c.stop).toHaveBeenCalledWith("files");
    stdin.write(DOWN);
    await tick(10);
    stdin.write("s");
    await tick();
    expect(c.start).toHaveBeenCalledWith("broken");
  });

  it("d asks y/n before removing; n cancels", async () => {
    const c = manager();
    const { stdin, lastFrame } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("d");
    await tick();
    expect(lastFrame()).toContain('Remove "files"');
    stdin.write("n");
    await tick();
    expect(c.remove).not.toHaveBeenCalled();
    stdin.write("d");
    await tick(10);
    stdin.write("y");
    await tick();
    expect(c.remove).toHaveBeenCalledWith("files");
  });

  it("desktop servers are read-only", async () => {
    const c = manager();
    const { stdin, lastFrame } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write(DOWN);
    await tick(10);
    stdin.write(DOWN);
    await tick(10);
    stdin.write("d");
    await tick();
    stdin.write("r");
    await tick();
    expect(c.remove).not.toHaveBeenCalled();
    expect(c.restart).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Manage in the desktop app");
  });

  it("shows an error when an action fails", async () => {
    const c = manager();
    c.restart.mockRejectedValue(new Error("boom"));
    const { stdin, lastFrame } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("r");
    await tick();
    expect(lastFrame()).toContain("boom");
  });

  it("/ filters by name, Esc clears the filter, then closes", async () => {
    const onClose = vi.fn();
    const { stdin, lastFrame } = render(<McpView control={manager()} onClose={onClose} width={100} />);
    await tick(10);
    stdin.write("/");
    await tick(10);
    stdin.write("doc");
    await tick();
    expect(lastFrame()).toMatch(/docs\s+desktop/);
    expect(lastFrame()).not.toMatch(/files\s+settings/);
    stdin.write("\x1b");
    await tick(60);
    expect(onClose).not.toHaveBeenCalled();
    expect(lastFrame()).toMatch(/files\s+settings/);
    stdin.write("\x1b");
    await tick(60);
    expect(onClose).toHaveBeenCalled();
  });

  it("Enter shows details; Esc goes back; control characters are cleaned", async () => {
    const c = manager([{ name: "ev\x1b[31mil", origin: "settings", state: "failed", reason: "bad\x07", tools: 0, command: "cmd \x1b[2J" }]);
    const { stdin, lastFrame } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("\r");
    await tick();
    const f = lastFrame() ?? "";
    expect(f).toContain("command  cmd");
    expect(f).not.toContain("\x07");
    stdin.write("\x1b");
    await tick(60);
    expect(lastFrame()).not.toContain("command  ");
  });
});

describe("McpView follow-ups", () => {
  it("calls onNotice once per successful change", async () => {
    const onNotice = vi.fn();
    const { stdin } = render(<McpView control={manager()} onNotice={onNotice} width={140} />);
    await tick(10);
    stdin.write("r");
    await tick();
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(MCP_CHANGE_NOTICE);
  });

  it("Enter while filtering ends filtering so r acts on the server", async () => {
    const c = manager();
    const { stdin, lastFrame } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("/");
    await tick(10);
    stdin.write("fil");
    await tick(10);
    stdin.write("\r");
    await tick(10);
    stdin.write("\x1b");
    await tick(60);
    stdin.write("r");
    await tick();
    expect(c.restart).toHaveBeenCalledWith("files");
    expect(lastFrame()).not.toContain("filr");
  });

  it("ignores a second action while one is pending", async () => {
    const c = manager();
    c.restart.mockImplementation(() => new Promise(() => {}));
    const { stdin } = render(<McpView control={c} width={100} />);
    await tick(10);
    stdin.write("r");
    await tick(10);
    stdin.write("r");
    await tick();
    expect(c.restart).toHaveBeenCalledTimes(1);
  });

  it("s on a desktop row is refused; d and s show success messages", async () => {
    const c = manager();
    const { stdin, lastFrame } = render(<McpView control={c} width={140} />);
    await tick(10);
    stdin.write("s");
    await tick();
    expect(lastFrame()).toContain("Stopped files.");
    stdin.write("d");
    await tick(10);
    stdin.write("y");
    await tick();
    expect(lastFrame()).toContain("Removed files.");
    stdin.write(DOWN);
    await tick(10);
    stdin.write(DOWN);
    await tick(10);
    stdin.write("s");
    await tick();
    expect(c.stop).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Manage in the desktop app");
  });

  it("strips ESC and [2J-style controls from server text", () => {
    const c = manager([{ name: "a\x1b[2Jb", origin: "settings", state: "failed", reason: "x\x1by", tools: 0, command: "c" }]);
    const f = render(<McpView control={c} width={100} />).lastFrame() ?? "";
    expect(f).not.toContain("\x1b[2J");
    expect(f).not.toContain("\x1b");
  });
});

describe("McpView: update and robustness", () => {
  const offer = { version: "2.0.0", from: "1.4.0", source: "npm" as const, repository: "https://github.com/example/files-mcp" };

  it("u shows the install warning, the repository and old → new version, and updates only on y", async () => {
    const updates = { check: vi.fn(async (n: string) => (n === "files" ? offer : undefined)), apply: vi.fn(async () => {}) };
    const onNotice = vi.fn();
    const { stdin, lastFrame } = render(<McpView control={manager()} updates={updates} onNotice={onNotice} width={240} />);
    await tick(10);
    expect(lastFrame()).not.toContain("Update to");
    stdin.write("\r");
    await tick();
    expect(updates.check).toHaveBeenCalledWith("files");
    expect(lastFrame()).toContain("Update to 2.0.0");
    stdin.write("u");
    await tick();
    const f = lastFrame() ?? "";
    expect(updates.apply).not.toHaveBeenCalled();
    expect(f).toContain("Update files from 1.4.0 to 2.0.0?");
    expect(f).toContain(installWarning("npm"));
    expect(f).toContain("https://github.com/example/files-mcp");
    expect(f).toContain("y update · n cancel (default)");
    stdin.write("y");
    await tick();
    expect(updates.apply).toHaveBeenCalledWith("files", "2.0.0");
    expect(onNotice).toHaveBeenCalledWith(MCP_CHANGE_NOTICE);
  });

  for (const [label, key] of [
    ["n", "n"],
    ["Enter", "\r"],
    ["Esc", "\x1b"],
  ] as const) {
    it(`u then ${label} cancels the update (No is the default)`, async () => {
      const updates = { check: vi.fn(async () => offer), apply: vi.fn(async () => {}) };
      const { stdin, lastFrame } = render(<McpView control={manager()} updates={updates} width={240} />);
      await tick(10);
      stdin.write("\r");
      await tick();
      stdin.write("u");
      await tick();
      expect(lastFrame()).toContain(installWarning("npm"));
      stdin.write(key);
      await tick(30);
      expect(updates.apply).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain(installWarning("npm"));
      expect(lastFrame()).toContain("Update of files cancelled.");
      // Still in the details: the offer stays.
      expect(lastFrame()).toContain("Update to 2.0.0");
    });
  }

  it("no offer for desktop servers or when nothing is newer", async () => {
    const updates = { check: vi.fn(async () => undefined), apply: vi.fn() };
    const { stdin, lastFrame } = render(<McpView control={manager()} updates={updates} width={120} />);
    await tick(10);
    stdin.write("\r");
    await tick();
    stdin.write("u");
    await tick();
    expect(lastFrame()).not.toContain("Update to");
    expect(updates.apply).not.toHaveBeenCalled();
  });

  it("an action that throws at once is not left pending", async () => {
    const c = manager();
    c.restart.mockImplementationOnce(() => {
      throw new Error("sync boom");
    });
    const { stdin, lastFrame } = render(<McpView control={c} width={120} />);
    await tick(10);
    stdin.write("r");
    await tick();
    expect(lastFrame()).toContain("sync boom");
    stdin.write("r");
    await tick();
    expect(c.restart).toHaveBeenCalledTimes(2);
    expect(lastFrame()).not.toContain("still busy");
  });
});

describe("McpView: an update that needs new settings", () => {
  it("says it needs a reinstall and u does nothing", async () => {
    const updates = { check: vi.fn(async () => ({ version: "3.0.0", from: "2.0.0", source: "npm" as const, needsReinstall: true })), apply: vi.fn() };
    const { stdin, lastFrame } = render(<McpView control={manager()} updates={updates} width={160} />);
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(lastFrame()).toContain("3.0.0 needs reinstall");
    expect(lastFrame()).not.toContain("Update to");
    stdin.write("u");
    await tick();
    expect(updates.apply).not.toHaveBeenCalled();
  });
});
