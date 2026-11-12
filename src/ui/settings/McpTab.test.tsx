import { vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn().mockResolvedValue(undefined) },
  mcp: { start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined), callTool: vi.fn(), listTools: vi.fn() },
  secrets: {
    get: vi.fn().mockResolvedValue(JSON.stringify({ TOKEN: "stored-secret" })),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  },
}));

import { McpTab } from "./McpTab";
import { useSettings } from "../../stores/settings";
import { useMcp } from "../../stores/mcp";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { mcp } from "../../engine/ipc";

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useMcp.setState({ status: {} });
  vi.mocked(mcp.start).mockReset().mockResolvedValue([{ name: "read_file", description: "", parameters: { type: "object" } }]);
});

test("adding a server persists it in settings and starts it", async () => {
  render(<McpTab />);
  fireEvent.click(screen.getByRole("button", { name: /add server/i }));
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: "Filesystem" } });
  fireEvent.change(screen.getByLabelText(/command/i), { target: { value: "npx -y @modelcontextprotocol/server-filesystem C:/tmp" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useSettings.getState().settings.mcpServers).toHaveLength(1));
  const s = useSettings.getState().settings.mcpServers[0];
  expect(s).toMatchObject({ name: "Filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"], enabled: true });
  await waitFor(() => expect(mcp.start).toHaveBeenCalledWith(expect.objectContaining({ id: s.id })));
  expect(await screen.findByText(/1 tool/)).toBeInTheDocument();
});

test("a failed start shows the error and the server can be removed", async () => {
  vi.mocked(mcp.start).mockRejectedValue(Object.assign(new Error("spawn failed"), { kind: "io" }));
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), mcpServers: [{ id: "x1", name: "Broken", command: "nope", args: [], env: {}, enabled: true }] },
    loaded: true,
  });
  render(<McpTab />);
  const row = screen.getByText("Broken").closest("li")!;
  fireEvent.click(within(row).getByRole("button", { name: /start/i }));
  expect(await screen.findByText(/spawn failed/)).toBeInTheDocument();
  fireEvent.click(within(row).getByRole("button", { name: /remove/i }));
  await waitFor(() => expect(useSettings.getState().settings.mcpServers).toHaveLength(0));
});

test("stored environment values are not shown when editing", () => {
  useSettings.setState({
    settings: {
      ...structuredClone(DEFAULT_SETTINGS),
      mcpServers: [{ id: "x1", name: "GH", command: "npx", args: [], env: {}, envKeys: ["TOKEN"], enabled: false }],
    },
    loaded: true,
  });
  render(<McpTab />);
  fireEvent.click(screen.getByRole("button", { name: /edit gh/i }));
  const textarea = screen.getByLabelText(/environment variables/i) as HTMLTextAreaElement;
  expect(textarea.value).toContain("TOKEN");
  expect(textarea.value).not.toContain("stored-secret");
});

test("disabling a server stops it and persists the flag", async () => {
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), mcpServers: [{ id: "x1", name: "FS", command: "npx", args: [], env: {}, enabled: true }] },
    loaded: true,
  });
  useMcp.setState({ status: { x1: { state: "running", tools: [{ name: "a", description: "" }, { name: "b", description: "" }, { name: "c", description: "" }] } } });
  render(<McpTab />);
  fireEvent.click(screen.getByRole("switch", { name: /enable fs/i }));
  await waitFor(() => expect(useSettings.getState().settings.mcpServers[0].enabled).toBe(false));
  await waitFor(() => expect(mcp.stop).toHaveBeenCalledWith("x1"));
});

test("a running server lists its tools when the tool count is clicked", () => {
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), mcpServers: [{ id: "x1", name: "FS", command: "npx", args: [], env: {}, enabled: true }] },
    loaded: true,
  });
  useMcp.setState({
    status: {
      x1: {
        state: "running",
        tools: [
          { name: "read_file", description: "Read the complete contents of a file" },
          { name: "list_directory", description: "" },
        ],
      },
    },
  });
  render(<McpTab />);
  const toggle = screen.getByRole("button", { name: /2 tools/i });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("read_file")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const list = screen.getByRole("list", { name: "Tools" });
  expect(within(list).getByText("read_file")).toBeInTheDocument();
  expect(within(list).getByText("Read the complete contents of a file")).toBeInTheDocument();
  expect(within(list).getByText("list_directory")).toBeInTheDocument();
  fireEvent.click(toggle);
  expect(screen.queryByText("read_file")).toBeNull();
});
