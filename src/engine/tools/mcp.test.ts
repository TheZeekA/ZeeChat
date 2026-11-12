import { vi } from "vitest";

vi.mock("../ipc", async (orig) => ({
  ...(await orig<typeof import("../ipc")>()),
  mcp: { start: vi.fn(), stop: vi.fn(), callTool: vi.fn(), listTools: vi.fn() },
}));

import { mcp } from "../ipc";
import { mcpToolName, splitMcpToolName, startMcpServer, stopMcpServer, mcpToolsFor } from "./mcp";
import { allTools, findTool } from "./registry";
import { DEFAULT_SETTINGS } from "../settingsDefaults";

const cfg = { id: "fs1", name: "Filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"], env: {}, enabled: true };

beforeEach(async () => {
  vi.mocked(mcp.start).mockReset().mockResolvedValue([
    { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { name: "list", description: "", parameters: { type: "object", properties: {} } },
  ]);
  vi.mocked(mcp.stop).mockReset().mockResolvedValue(undefined);
  vi.mocked(mcp.callTool).mockReset().mockResolvedValue({ content: "file body", isError: false });
  await stopMcpServer("fs1");
});

test("tool names are namespaced per server, valid for OpenAI, and reversible", () => {
  const n = mcpToolName("fs1", "read_file");
  expect(n).toBe("mcp__fs1__read_file");
  expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(splitMcpToolName(n)).toEqual({ serverId: "fs1", tool: "read_file" });
  expect(splitMcpToolName("web_search")).toBeNull();
  expect(mcpToolName("a b", "tool.name/with:odd").length).toBeLessThanOrEqual(64);
  expect(mcpToolName("a b", "tool.name/with:odd")).toMatch(/^[a-zA-Z0-9_-]+$/);
});

test("long tool names stay distinct after truncation", () => {
  const a = mcpToolName("s", "x".repeat(100));
  const b = mcpToolName("s", `${"x".repeat(99)}y`);
  expect(a.length).toBeLessThanOrEqual(64);
  expect(b.length).toBeLessThanOrEqual(64);
  expect(a).not.toBe(b);
  expect(a).toMatch(/^[a-zA-Z0-9_-]+$/);
});

test("startMcpServer registers one Tool per server tool and runs calls through IPC", async () => {
  const tools = await startMcpServer(cfg);
  expect(mcp.start).toHaveBeenCalledWith(expect.objectContaining({ id: "fs1", command: "npx" }));
  expect(tools.map((t) => t.definition.name)).toEqual(["mcp__fs1__read_file", "mcp__fs1__list"]);
  expect(tools[1].definition.description).toContain("Filesystem");
  const registered = findTool("mcp__fs1__read_file")!;
  expect(registered).toBeDefined();
  expect(await registered.run({ path: "a.txt" }, { settings: DEFAULT_SETTINGS })).toBe("file body");
  expect(mcp.callTool).toHaveBeenCalledWith("fs1", "read_file", { path: "a.txt" });
  expect(mcpToolsFor("fs1")).toHaveLength(2);
  expect(tools.map((t) => t.mcpTool)).toEqual([
    { name: "read_file", description: "Read a file" },
    { name: "list", description: "" },
  ]);
});

test("error results come back prefixed with Error: so the runner flags them", async () => {
  await startMcpServer(cfg);
  vi.mocked(mcp.callTool).mockResolvedValue({ content: "denied", isError: true });
  expect(await findTool("mcp__fs1__read_file")!.run({}, { settings: DEFAULT_SETTINGS })).toBe("Error: denied");
});

test("stopMcpServer unregisters its tools and restarting replaces them", async () => {
  await startMcpServer(cfg);
  await stopMcpServer("fs1");
  expect(mcp.stop).toHaveBeenCalledWith("fs1");
  expect(findTool("mcp__fs1__read_file")).toBeUndefined();
  expect(allTools().filter((t) => t.definition.name.startsWith("mcp__"))).toHaveLength(0);

  await startMcpServer(cfg);
  vi.mocked(mcp.start).mockResolvedValue([{ name: "only", description: "", parameters: { type: "object" } }]);
  await startMcpServer(cfg);
  expect(allTools().filter((t) => t.definition.name.startsWith("mcp__fs1__")).map((t) => t.definition.name)).toEqual(["mcp__fs1__only"]);
});
