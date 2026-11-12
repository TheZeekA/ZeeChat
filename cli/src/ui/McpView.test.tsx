import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { McpStatus } from "../mcp/control";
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
