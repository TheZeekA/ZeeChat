// Secrets must never reach SQLite (plain text on disk) or exports: API keys belong in Credential Manager.
import { vi } from "vitest";
import type { Conversation, ProviderConfig } from "../engine/types";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  db: {
    listProviders: vi.fn(),
    upsertProvider: vi.fn(),
    deleteProvider: vi.fn(),
    getSettings: vi.fn(),
    setSettings: vi.fn(),
    listMessages: vi.fn(),
    getConversation: vi.fn(),
  },
  secrets: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
}));
vi.mock("../engine/tools/mcp", () => ({
  startMcpServer: vi.fn().mockResolvedValue([]),
  stopMcpServer: vi.fn(),
  onMcpServerExit: vi.fn(),
  markMcpServerExited: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

import { db, secrets } from "../engine/ipc";
import { headersSecretKeyFor, useProviders } from "./providers";
import { useSettings } from "./settings";
import { useMcp } from "./mcp";
import { buildJsonBundle } from "../engine/export";
import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";

const KEY = "sk-live-DO-NOT-PERSIST-1234567890";

const p1: ProviderConfig = {
  id: "p1",
  kind: "openai",
  name: "OpenAI",
  baseUrl: "https://api.openai.com/v1",
  hasApiKey: false,
  enabled: true,
  models: [],
};

const persisted = () =>
  JSON.stringify([
    ...vi.mocked(db.upsertProvider).mock.calls,
    ...vi.mocked(db.setSettings).mock.calls,
  ]);

beforeEach(() => {
  const vault = new Map<string, string>();
  vi.mocked(secrets.set).mockReset().mockImplementation(async (k: string, v: string) => void vault.set(k, v));
  vi.mocked(secrets.get).mockReset().mockImplementation(async (k: string) => vault.get(k) ?? null);
  vi.mocked(secrets.delete).mockReset().mockImplementation(async (k: string) => void vault.delete(k));
  vi.mocked(db.upsertProvider).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.deleteProvider).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.setSettings).mockReset().mockResolvedValue(undefined);
  useProviders.setState({ providers: [], loaded: true });
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
});

test("saving a provider sends the API key only to Credential Manager, never to the database", async () => {
  await useProviders.getState().save(p1, KEY);
  expect(secrets.set).toHaveBeenCalledWith("provider:p1", KEY);
  expect(db.upsertProvider).toHaveBeenCalled();
  expect(persisted()).not.toContain(KEY);
  expect(JSON.stringify(useProviders.getState().providers)).not.toContain(KEY);
});

test("extra-header values (Authorization etc.) go to Credential Manager; the row keeps only the names", async () => {
  await useProviders.getState().save({ ...p1, headers: { Authorization: `Bearer ${KEY}`, "HTTP-Referer": "https://x.example" } });
  expect(persisted()).not.toContain(KEY);
  expect(persisted()).toContain("Authorization");
  expect(await secrets.get(headersSecretKeyFor("p1"))).toContain(KEY);
  // requests still get the real value
  expect(useProviders.getState().find("p1")?.headers?.Authorization).toBe(`Bearer ${KEY}`);
});

test("extra-header values are restored on load, and plain-text ones from older versions are moved", async () => {
  await secrets.set(headersSecretKeyFor("p1"), JSON.stringify({ Authorization: `Bearer ${KEY}` }));
  vi.mocked(db.listProviders).mockResolvedValue([
    { ...p1, headers: { Authorization: "" } },
    { ...p1, id: "p2", headers: { "x-api-key": KEY } },
  ]);
  await useProviders.getState().load();
  expect(useProviders.getState().find("p1")?.headers?.Authorization).toBe(`Bearer ${KEY}`);
  expect(useProviders.getState().find("p2")?.headers?.["x-api-key"]).toBe(KEY);
  expect(persisted()).not.toContain(KEY);
  expect(await secrets.get(headersSecretKeyFor("p2"))).toContain(KEY);
});

test("removing a provider also deletes its stored key", async () => {
  await useProviders.getState().save(p1, KEY);
  await useProviders.getState().remove("p1");
  expect(await secrets.get("provider:p1")).toBeNull();
});

test("a JSON export contains conversations and messages only, no provider keys", async () => {
  await useProviders.getState().save(p1, KEY);
  const conv: Conversation = { id: "c", title: "t", createdAt: 0, updatedAt: 0, providerId: "p1", modelId: "m", pinned: false, archived: false };
  vi.mocked(db.getConversation).mockResolvedValue(conv);
  vi.mocked(db.listMessages).mockResolvedValue([{ id: "m", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }]);
  const bundle = await buildJsonBundle([conv]);
  expect(JSON.stringify(bundle)).not.toContain(KEY);
  expect(Object.keys(bundle)).toEqual(["app", "version", "exportedAt", "conversations"]);
});

test("MCP server tokens are not written to the database in plain text", async () => {
  await useMcp.getState().addServer({ name: "github", command: "npx", args: ["@mcp/github"], env: { GITHUB_TOKEN: KEY }, enabled: false });
  expect(db.setSettings).toHaveBeenCalled();
  expect(persisted()).not.toContain(KEY);
  const saved = useSettings.getState().settings.mcpServers[0];
  expect(saved.envKeys).toEqual(["GITHUB_TOKEN"]);
  expect(await secrets.get(`mcp-env:${saved.id}`)).toContain(KEY);
});

test("toggling a server keeps its stored tokens; removing it deletes them", async () => {
  const saved = await useMcp.getState().addServer({ name: "github", command: "npx", args: [], env: { GITHUB_TOKEN: KEY }, enabled: false });
  await useMcp.getState().updateServer({ ...saved, enabled: false });
  expect(await secrets.get(`mcp-env:${saved.id}`)).toContain(KEY);
  await useMcp.getState().removeServer(saved.id);
  expect(await secrets.get(`mcp-env:${saved.id}`)).toBeNull();
  expect(persisted()).not.toContain(KEY);
});

test("tokens left in settings by older versions are moved to Credential Manager at launch", async () => {
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), mcpServers: [{ id: "old", name: "gh", command: "npx", args: [], env: { GITHUB_TOKEN: KEY }, enabled: false }] },
    loaded: true,
  });
  await useMcp.getState().startEnabled();
  expect(useSettings.getState().settings.mcpServers[0]).toMatchObject({ env: {}, envKeys: ["GITHUB_TOKEN"] });
  expect(await secrets.get("mcp-env:old")).toContain(KEY);
  expect(JSON.stringify(vi.mocked(db.setSettings).mock.calls.at(-1))).not.toContain(KEY);
});
