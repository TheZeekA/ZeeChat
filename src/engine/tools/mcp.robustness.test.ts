// How MCP server failures (reported by Rust, see src-tauri/tests/mcp_robustness.rs) reach the
// model and the Settings status.
import { vi } from "vitest";

vi.mock("../ipc", async (orig) => ({
  ...(await orig<typeof import("../ipc")>()),
  mcp: { start: vi.fn(), stop: vi.fn(), callTool: vi.fn(), listTools: vi.fn() },
}));

import { AppError, mcp } from "../ipc";
import { markMcpServerExited, startMcpServer, stopMcpServer } from "./mcp";
import { runTool } from "./registry";
import { useMcp } from "../../stores/mcp";
import { DEFAULT_SETTINGS } from "../settingsDefaults";

const cfg = { id: "db1", name: "Database", command: "node", args: ["server.mjs"], env: {}, enabled: true };
const ctx = { settings: DEFAULT_SETTINGS };

beforeEach(async () => {
  vi.mocked(mcp.start).mockReset().mockResolvedValue([{ name: "query", description: "Run SQL", parameters: { type: "object", properties: {} } }]);
  vi.mocked(mcp.stop).mockReset().mockResolvedValue(undefined);
  vi.mocked(mcp.callTool).mockReset();
  await stopMcpServer("db1");
  useMcp.setState({ status: {} });
});

test("a server crash mid-call becomes an Error: tool result instead of breaking the turn", async () => {
  await startMcpServer(cfg);
  vi.mocked(mcp.callTool).mockRejectedValue(new AppError("network", "MCP server `node` exited before replying"));
  const r = await runTool("mcp__db1__query", {}, ctx);
  expect(r.isError).toBe(true);
  expect(r.content).toBe("Error: MCP server `node` exited before replying");
});

test("a timed-out call becomes an Error: tool result", async () => {
  await startMcpServer(cfg);
  vi.mocked(mcp.callTool).mockRejectedValue(new AppError("network", "MCP request `tools/call` timed out"));
  const r = await runTool("mcp__db1__query", {}, ctx);
  expect(r).toEqual({ content: "Error: MCP request `tools/call` timed out", isError: true });
});

test("a failed start shows the reason in the server status and registers no tools", async () => {
  vi.mocked(mcp.start).mockRejectedValue(new AppError("io", "Could not start `node`: MCP server `node` exited before replying"));
  await useMcp.getState().start(cfg);
  expect(useMcp.getState().status.db1).toEqual({ state: "error", message: "Could not start `node`: MCP server `node` exited before replying" });
  const r = await runTool("mcp__db1__query", {}, ctx);
  expect(r).toEqual({ content: "Unknown tool: mcp__db1__query", isError: true });
});

test("one server failing to start doesn't affect another", async () => {
  vi.mocked(mcp.start).mockImplementation(async (c) => {
    if (c.id === "bad") throw new AppError("io", "Could not start `nope`");
    return [{ name: "query", description: "", parameters: { type: "object", properties: {} } }];
  });
  vi.mocked(mcp.callTool).mockResolvedValue({ content: "rows", isError: false });
  await Promise.all([useMcp.getState().start({ ...cfg, id: "bad", command: "nope" }), useMcp.getState().start(cfg)]);
  expect(useMcp.getState().status.bad.state).toBe("error");
  expect(useMcp.getState().status.db1).toEqual({ state: "running", tools: [{ name: "query", description: "" }] });
  expect(await runTool("mcp__db1__query", {}, ctx)).toEqual({ content: "rows", isError: false });
  await stopMcpServer("bad");
});

test("a server that crashed is no longer shown as running and its tools are withdrawn", async () => {
  await useMcp.getState().start(cfg);
  vi.mocked(mcp.callTool).mockRejectedValue(new AppError("network", "MCP server `node` exited before replying: fatal: db gone"));
  await runTool("mcp__db1__query", {}, ctx);
  expect(useMcp.getState().status.db1).toEqual({ state: "error", message: "MCP server `node` exited before replying: fatal: db gone" });
  expect(await runTool("mcp__db1__query", {}, ctx)).toEqual({ content: "Unknown tool: mcp__db1__query", isError: true });
});

test("an exit reported by Rust marks the server errored and withdraws its tools", async () => {
  await useMcp.getState().start(cfg);
  markMcpServerExited("db1", "MCP server `node` stopped unexpectedly (exit code 3)");
  expect(useMcp.getState().status.db1).toEqual({ state: "error", message: "MCP server `node` stopped unexpectedly (exit code 3)" });
  expect((await runTool("mcp__db1__query", {}, ctx)).content).toBe("Unknown tool: mcp__db1__query");
});

test("a huge MCP result is truncated before it reaches the model", async () => {
  await startMcpServer(cfg);
  vi.mocked(mcp.callTool).mockResolvedValue({ content: "x".repeat(10 * 1024 * 1024), isError: false });
  const r = await runTool("mcp__db1__query", {}, ctx);
  expect(r.content.length).toBeLessThanOrEqual(100_000);
  expect(r.content).toMatch(/\[truncated: [\d,]+ more characters\]$/);
});
