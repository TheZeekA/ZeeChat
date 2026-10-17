import { vi } from "vitest";
import type { ProviderConfig } from "../engine/types";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  db: { listProviders: vi.fn(), upsertProvider: vi.fn(), deleteProvider: vi.fn() },
  secrets: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
}));
vi.mock("../engine/providers", async (orig) => ({
  ...(await orig<typeof import("../engine/providers")>()),
  getAdapter: vi.fn(),
}));

import { db, secrets } from "../engine/ipc";
import { getAdapter } from "../engine/providers";
import { __resetRefreshState, useProviders } from "./providers";

const p1: ProviderConfig = {
  id: "p1",
  kind: "openai",
  name: "OpenAI",
  baseUrl: "https://api.openai.com/v1",
  hasApiKey: false,
  enabled: true,
  models: [],
};

beforeEach(() => {
  vi.mocked(db.listProviders).mockReset().mockResolvedValue([]);
  vi.mocked(db.upsertProvider).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.deleteProvider).mockReset().mockResolvedValue(undefined);
  // In-memory Credential Manager.
  const vault = new Map<string, string>();
  vi.mocked(secrets.set).mockReset().mockImplementation(async (k: string, v: string) => void vault.set(k, v));
  vi.mocked(secrets.get).mockReset().mockImplementation(async (k: string) => vault.get(k) ?? null);
  vi.mocked(secrets.delete).mockReset().mockImplementation(async (k: string) => void vault.delete(k));
  vi.mocked(getAdapter).mockReset();
  __resetRefreshState();
  useProviders.setState({ providers: [], loaded: false });
});

test("save stores the key under provider:<id>, flags hasApiKey and upserts", async () => {
  await useProviders.getState().save(p1, "sk-1");
  expect(secrets.set).toHaveBeenCalledWith("provider:p1", "sk-1");
  expect(db.upsertProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "p1", hasApiKey: true }));
  expect(useProviders.getState().providers[0].hasApiKey).toBe(true);
});

test("save with null key deletes the secret; undefined leaves it alone", async () => {
  await useProviders.getState().save({ ...p1, hasApiKey: true }, null);
  expect(secrets.delete).toHaveBeenCalledWith("provider:p1");
  expect(useProviders.getState().providers[0].hasApiKey).toBe(false);
  vi.mocked(secrets.set).mockClear();
  vi.mocked(secrets.delete).mockClear();
  await useProviders.getState().save({ ...p1, name: "Renamed", hasApiKey: true });
  expect(secrets.set).not.toHaveBeenCalled();
  expect(secrets.delete).not.toHaveBeenCalled();
  expect(useProviders.getState().providers[0].name).toBe("Renamed");
});

test("a key stored earlier in the form (Refresh models) survives a Save whose draft says no key", async () => {
  // First setup: Refresh models saves the typed key, then Save sends a draft built before the key existed.
  await useProviders.getState().save({ ...p1, hasApiKey: true }, "AIza-1");
  await useProviders.getState().save({ ...p1, hasApiKey: false });
  expect(useProviders.getState().providers[0].hasApiKey).toBe(true);
  expect(db.upsertProvider).toHaveBeenLastCalledWith(expect.objectContaining({ hasApiKey: true }));
});

test("save fails loudly when the key doesn't read back from Credential Manager", async () => {
  vi.mocked(secrets.set).mockResolvedValueOnce(undefined); // write silently lost
  await expect(useProviders.getState().save({ ...p1, id: "p9" }, "AIza-2")).rejects.toThrow(/Credential Manager/);
  expect(db.upsertProvider).not.toHaveBeenCalled();
});

test("load repairs hasApiKey from Credential Manager", async () => {
  await secrets.set("provider:p1", "AIza-3");
  vi.mocked(db.listProviders).mockResolvedValue([{ ...p1, hasApiKey: false }, { ...p1, id: "p2", hasApiKey: true }]);
  await useProviders.getState().load();
  const [a, b] = useProviders.getState().providers;
  expect(a.hasApiKey).toBe(true); // key present, flag was wrong
  expect(b.hasApiKey).toBe(false); // flag said key, none stored
  expect(db.upsertProvider).toHaveBeenCalledTimes(2);
});

test("remove deletes provider and its secret", async () => {
  useProviders.setState({ providers: [p1] });
  await useProviders.getState().remove("p1");
  expect(db.deleteProvider).toHaveBeenCalledWith("p1");
  expect(secrets.delete).toHaveBeenCalledWith("provider:p1");
  expect(useProviders.getState().providers).toEqual([]);
});

test("refreshModels lists via the adapter, merges user overrides and persists", async () => {
  useProviders.setState({ providers: [{ ...p1, hasApiKey: true, models: [{ id: "gpt-4o", vision: false, tools: true }] }] });
  vi.mocked(secrets.get).mockResolvedValue("sk-1");
  const listModels = vi.fn().mockResolvedValue([
    { id: "gpt-4o", vision: true, tools: true },
    { id: "gpt-4.1", vision: true, tools: true },
  ]);
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn() });

  const models = await useProviders.getState().refreshModels("p1");
  expect(listModels).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), "sk-1");
  // user's override (vision:false) wins over the fresh listing
  expect(models).toEqual([
    { id: "gpt-4o", vision: false, tools: true },
    { id: "gpt-4.1", vision: true, tools: true },
  ]);
  expect(db.upsertProvider).toHaveBeenCalledWith(expect.objectContaining({ models }));
});

test("testConnection reports success with the model count or a readable failure", async () => {
  useProviders.setState({ providers: [p1] });
  vi.mocked(getAdapter).mockReturnValue({
    kind: "openai",
    listModels: vi.fn().mockResolvedValue([{ id: "a" }, { id: "b" }]),
    chat: vi.fn(),
  });
  expect(await useProviders.getState().testConnection(p1)).toEqual({ ok: true, message: "Connected. 2 models available." });

  vi.mocked(getAdapter).mockReturnValue({
    kind: "openai",
    listModels: vi.fn().mockRejectedValue(Object.assign(new Error("Incorrect API key"), { kind: "auth" })),
    chat: vi.fn(),
  });
  expect(await useProviders.getState().testConnection(p1)).toEqual({ ok: false, message: "Incorrect API key" });
});

test("modelOptions flattens enabled providers only", () => {
  useProviders.setState({
    providers: [
      { ...p1, models: [{ id: "gpt-4o" }] },
      { ...p1, id: "p2", name: "Off", enabled: false, models: [{ id: "x" }] },
    ],
  });
  expect(useProviders.getState().modelOptions()).toEqual([
    { providerId: "p1", providerName: "OpenAI", kind: "openai", model: { id: "gpt-4o" } },
  ]);
});

test("refreshModels keeps user params but takes server facts (context, think levels) from the fresh list", async () => {
  useProviders.setState({
    providers: [{ ...p1, kind: "ollama", models: [{ id: "q", contextLength: 2048, reasoning: false, params: { topK: 5 } }] }],
  });
  const listModels = vi.fn().mockResolvedValue([{ id: "q", contextLength: 40960, reasoning: true, thinkLevels: ["low"] }]);
  vi.mocked(getAdapter).mockReturnValue({ kind: "ollama", listModels, chat: vi.fn() });
  expect(await useProviders.getState().refreshModels("p1")).toEqual([
    { id: "q", contextLength: 40960, reasoning: true, thinkLevels: ["low"], params: { topK: 5 } },
  ]);
});

test("refreshModels takes display names from the server (a renamed llama-swap model shows its new name)", async () => {
  useProviders.setState({
    providers: [{ ...p1, models: [{ id: "a", label: "Old A", params: { topK: 5 } }, { id: "b", label: "Old B" }] }],
  });
  const listModels = vi.fn().mockResolvedValue([{ id: "a", label: "New A" }, { id: "b" }]);
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn() });
  expect(await useProviders.getState().refreshModels("p1")).toEqual([{ id: "a", label: "New A", params: { topK: 5 } }, { id: "b" }]);
});

test("refreshModels detects the flavor of an unknown OpenAI-compatible server and re-lists with it", async () => {
  const local = { ...p1, baseUrl: "http://localhost:9000/v1" };
  useProviders.setState({ providers: [local] });
  const listModels = vi.fn().mockImplementation(async (cfg: ProviderConfig) =>
    cfg.flavor === "llamacpp" ? [{ id: "m", contextLength: 4096 }] : [{ id: "m" }],
  );
  const detectFlavor = vi.fn().mockResolvedValue("llamacpp");
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn(), detectFlavor });
  const models = await useProviders.getState().refreshModels("p1");
  expect(models).toEqual([{ id: "m", contextLength: 4096 }]);
  expect(useProviders.getState().providers[0].flavor).toBe("llamacpp");
  expect(db.upsertProvider).toHaveBeenCalledWith(expect.objectContaining({ flavor: "llamacpp" }));

  // a local URL is re-identified on every Refresh (the server behind the port may have changed)...
  detectFlavor.mockClear();
  await useProviders.getState().refreshModels("p1");
  expect(detectFlavor).toHaveBeenCalledTimes(1);
  // ...but a detection that only finds "generic" never replaces a known server type
  detectFlavor.mockResolvedValue("generic");
  await useProviders.getState().refreshModels("p1");
  expect(useProviders.getState().providers[0].flavor).toBe("llamacpp");
  // a known hosted one is never probed
  useProviders.setState({ providers: [{ ...p1, flavor: "generic" }] });
  detectFlavor.mockClear();
  await useProviders.getState().refreshModels("p1");
  expect(detectFlavor).not.toHaveBeenCalled();
});

test("a local provider stored as generic is re-detected (llama-swap) and re-listed with the new flavor", async () => {
  const swap = { ...p1, baseUrl: "http://127.0.0.1:9931/v1", flavor: "generic" as const, models: [{ id: "qwen", contextLength: 65536 }] };
  useProviders.setState({ providers: [swap] });
  const listModels = vi.fn().mockImplementation(async (cfg: ProviderConfig) => (cfg.flavor === "llamaswap" ? [{ id: "qwen", label: "Qwen" }] : [{ id: "qwen" }]));
  const detectFlavor = vi.fn().mockResolvedValue("llamaswap");
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn(), detectFlavor });
  const models = await useProviders.getState().refreshModels("p1");
  expect(useProviders.getState().providers[0].flavor).toBe("llamaswap");
  // the context length learnt while the model was loaded survives a listing without it (unloaded)
  expect(models).toEqual([{ id: "qwen", label: "Qwen", contextLength: 65536 }]);
  expect(listModels).toHaveBeenLastCalledWith(expect.objectContaining({ flavor: "llamaswap" }), undefined);
});

test("load() runs one background detection per local generic/unknown provider", async () => {
  const swap = { ...p1, id: "swap", baseUrl: "http://127.0.0.1:9931/v1", flavor: "generic" as const };
  const off = { ...swap, id: "off", enabled: false };
  vi.mocked(db.listProviders).mockResolvedValue([p1, swap, off]);
  const detectFlavor = vi.fn().mockResolvedValue("llamaswap");
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels: vi.fn().mockResolvedValue([{ id: "m" }]), chat: vi.fn(), detectFlavor });
  await useProviders.getState().load();
  await vi.waitFor(() => expect(useProviders.getState().find("swap")?.flavor).toBe("llamaswap"));
  expect(detectFlavor).toHaveBeenCalledTimes(1);
  expect(useProviders.getState().find("off")?.flavor).toBe("generic");
});

describe("local model lists stay current", () => {
  const ollama: ProviderConfig = { ...p1, id: "ol", kind: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434", models: [{ id: "old" }] };
  const swap: ProviderConfig = { ...p1, id: "swap", name: "Swap", baseUrl: "http://127.0.0.1:9931/v1", flavor: "llamaswap", models: [{ id: "qwen", label: "Old name" }] };
  const hosted: ProviderConfig = { ...p1, models: [{ id: "gpt-4o" }] };
  const off: ProviderConfig = { ...ollama, id: "off", enabled: false };

  test("load() re-lists every enabled local provider in the background, never hosted or disabled ones", async () => {
    vi.mocked(db.listProviders).mockResolvedValue([ollama, swap, hosted, off]);
    const listModels = vi.fn().mockImplementation(async (cfg: ProviderConfig) => (cfg.id === "swap" ? [{ id: "qwen", label: "New name" }] : [{ id: "new" }]));
    vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn(), detectFlavor: vi.fn().mockResolvedValue("llamaswap") });
    await useProviders.getState().load();
    await vi.waitFor(() => expect(useProviders.getState().find("swap")?.models).toEqual([{ id: "qwen", label: "New name" }]));
    await vi.waitFor(() => expect(useProviders.getState().find("ol")?.models).toEqual([{ id: "new" }]));
    expect(listModels.mock.calls.map(([cfg]) => cfg.id).sort()).toEqual(["ol", "swap"]);
    expect(useProviders.getState().find("p1")?.models).toEqual([{ id: "gpt-4o" }]);
  });

  test("refreshLocal waits the minimum age per provider; an unreachable server keeps its list; no change, no write", async () => {
    useProviders.setState({ providers: [ollama], loaded: true });
    const listModels = vi.fn().mockResolvedValue([{ id: "old" }]);
    vi.mocked(getAdapter).mockReturnValue({ kind: "ollama", listModels, chat: vi.fn() });
    useProviders.getState().refreshLocal(30_000);
    await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(1));
    useProviders.getState().refreshLocal(30_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(listModels).toHaveBeenCalledTimes(1);
    // the same list again: nothing written
    expect(db.upsertProvider).not.toHaveBeenCalled();
    // without a minimum age it lists again; a failure leaves the stored models alone
    listModels.mockRejectedValueOnce(new Error("connection refused"));
    useProviders.getState().refreshLocal();
    await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(useProviders.getState().find("ol")?.models).toEqual([{ id: "old" }]);
  });
});

test("hosted preset URLs are generic without probing; testConnection reports a new flavor", async () => {
  const detectFlavor = vi.fn().mockResolvedValue("lmstudio");
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels: vi.fn().mockResolvedValue([{ id: "a" }]), chat: vi.fn(), detectFlavor });
  expect(await useProviders.getState().testConnection(p1)).toEqual({ ok: true, message: "Connected. 1 model available.", flavor: "generic" });
  expect(detectFlavor).not.toHaveBeenCalled();
  const local = { ...p1, baseUrl: "http://localhost:1234/v1" };
  expect((await useProviders.getState().testConnection(local)).flavor).toBe("lmstudio");
  expect((await useProviders.getState().testConnection({ ...local, flavor: "lmstudio" })).flavor).toBeUndefined();
});

test("setModelParams stores cleaned per-model overrides and clears them", async () => {
  useProviders.setState({ providers: [{ ...p1, models: [{ id: "a" }, { id: "b" }] }] });
  await useProviders.getState().setModelParams("p1", "a", { numCtx: 16384, stop: [] });
  expect(useProviders.getState().providers[0].models).toEqual([{ id: "a", params: { numCtx: 16384 } }, { id: "b" }]);
  expect(db.upsertProvider).toHaveBeenLastCalledWith(expect.objectContaining({ models: [{ id: "a", params: { numCtx: 16384 } }, { id: "b" }] }));
  await useProviders.getState().setModelParams("p1", "a", undefined);
  expect(useProviders.getState().providers[0].models[0]).toEqual({ id: "a" });
});

test("ensureFlavor detects local OpenAI-compatible providers without a recognised type once, never hosted or known ones", async () => {
  const legacy = { ...p1, id: "old", baseUrl: "http://192.168.1.20:8080/v1" };
  const hosted = { ...p1, id: "hosted" };
  const known = { ...legacy, id: "known", flavor: "lmstudio" as const };
  useProviders.setState({ providers: [legacy, hosted, known] });
  const listModels = vi.fn().mockResolvedValue([{ id: "m" }]);
  const detectFlavor = vi.fn().mockResolvedValue("llamacpp");
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn(), detectFlavor });

  useProviders.getState().ensureFlavor("old");
  useProviders.getState().ensureFlavor("old");
  useProviders.getState().ensureFlavor("hosted");
  useProviders.getState().ensureFlavor("known");
  await vi.waitFor(() => expect(useProviders.getState().find("old")?.flavor).toBe("llamacpp"));
  expect(detectFlavor).toHaveBeenCalledTimes(1);
  expect(useProviders.getState().find("hosted")?.flavor).toBeUndefined();
});

test("refreshModels keeps per-model params edited while the listing was in flight", async () => {
  useProviders.setState({ providers: [{ ...p1, models: [{ id: "gpt-4o", vision: true, tools: true }] }] });
  let listed!: (v: unknown) => void;
  const listModels = vi.fn().mockReturnValue(new Promise((r) => (listed = r)));
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn() });
  const refreshing = useProviders.getState().refreshModels("p1");
  await useProviders.getState().setModelParams("p1", "gpt-4o", { temperature: 0.5 });
  listed([{ id: "gpt-4o", vision: true, tools: true }]);
  const models = await refreshing;
  expect(models[0].params).toEqual({ temperature: 0.5 });
  expect(useProviders.getState().find("p1")?.models[0].params).toEqual({ temperature: 0.5 });
});

test("noteThinkOff records what a reply showed, only writes on a change, and survives a model refresh", async () => {
  useProviders.setState({ providers: [{ ...p1, models: [{ id: "a" }, { id: "b" }] }] });
  await useProviders.getState().noteThinkOff("p1", "a", true);
  expect(useProviders.getState().providers[0].models).toEqual([{ id: "a", ignoresThinkOff: true }, { id: "b" }]);
  expect(db.upsertProvider).toHaveBeenCalledTimes(1);
  await useProviders.getState().noteThinkOff("p1", "a", true);
  expect(db.upsertProvider).toHaveBeenCalledTimes(1);

  const listModels = vi.fn().mockResolvedValue([{ id: "a" }, { id: "b" }]);
  vi.mocked(getAdapter).mockReturnValue({ kind: "openai", listModels, chat: vi.fn() });
  expect(await useProviders.getState().refreshModels("p1")).toEqual([{ id: "a", ignoresThinkOff: true }, { id: "b" }]);

  // A later reply that followed the setting (e.g. a fixed chat template) clears the warning.
  await useProviders.getState().noteThinkOff("p1", "a", false);
  expect(useProviders.getState().providers[0].models[0]).toEqual({ id: "a", ignoresThinkOff: false });
});
