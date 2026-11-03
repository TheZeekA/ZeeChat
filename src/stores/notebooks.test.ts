vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  secrets: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn() },
  notebooks: { list: vi.fn(async () => []), get: vi.fn(), create: vi.fn(async () => {}), update: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
}));

import { notebooks as api } from "../engine/ipc";
import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";
import type { Notebook, ProviderConfig } from "../engine/types";
import { fakeHttpRoutes } from "../test/routes";
import { completionProviders, SAVE_DELAY_MS, UNTITLED_NOTEBOOK, useNotebooks } from "./notebooks";
import { useProviders } from "./providers";
import { useSettings } from "./settings";

const ollama: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "llama3" }] };
const claude: ProviderConfig = { id: "a", kind: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", hasApiKey: true, enabled: true, models: [{ id: "claude" }] };

const nb = (over: Partial<Notebook> = {}): Notebook => ({ id: "n1", title: "Story", content: "Once upon a time", providerId: "o", modelId: "llama3", createdAt: 1, updatedAt: 1, ...over });

const ndjson = (...parts: string[]) => ({
  chunks: [...parts.map((p) => JSON.stringify({ response: p, done: false }) + "\n"), JSON.stringify({ response: "", done: true, done_reason: "stop", eval_count: parts.length }) + "\n"],
});

beforeEach(() => {
  vi.mocked(api.update).mockClear();
  vi.mocked(api.create).mockClear();
  useProviders.setState({ providers: [claude, ollama], loaded: true });
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), generation: { ...DEFAULT_SETTINGS.generation, usePresets: false } } });
  useNotebooks.setState({ items: [nb()], activeId: "n1", generating: false, error: undefined, usage: undefined, last: null, loaded: true });
});

describe("notebooks store", () => {
  it("only offers providers with raw completion", () => {
    expect(completionProviders([claude, ollama]).map((p) => p.id)).toEqual(["o"]);
  });

  it("creates a notebook on the first capable model and opens it", async () => {
    const n = await useNotebooks.getState().create();
    expect(n).toMatchObject({ title: UNTITLED_NOTEBOOK, content: "", providerId: "o", modelId: "llama3" });
    expect(api.create).toHaveBeenCalledWith(n);
    expect(useNotebooks.getState().activeId).toBe(n.id);
    expect(useNotebooks.getState().items[0].id).toBe(n.id);
  });

  it("autosaves edits after a pause, once", async () => {
    vi.useFakeTimers();
    try {
      useNotebooks.getState().setContent("A");
      useNotebooks.getState().setContent("AB");
      expect(api.update).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 10);
      expect(api.update).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.update).mock.calls[0][0]).toMatchObject({ id: "n1", content: "AB" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a failed background save instead of losing it silently", async () => {
    vi.mocked(api.update).mockRejectedValueOnce(new Error("disk full"));
    useNotebooks.getState().setContent("AB");
    await useNotebooks.getState().flush();
    expect(useNotebooks.getState().saveError).toMatch(/disk full/);
    useNotebooks.getState().clearSaveError();
    expect(useNotebooks.getState().saveError).toBeUndefined();
  });

  it("generates at the cursor, saves, and undo restores the text", async () => {
    const reqs = fakeHttpRoutes((r) => (r.url.endsWith("/api/generate") ? ndjson(" there", " was") : undefined));
    await useNotebooks.getState().generate(9); // after "Once upon"
    const s = useNotebooks.getState();
    expect(JSON.parse(reqs[0].body!)).toMatchObject({ model: "llama3", prompt: "Once upon", raw: true, options: { num_predict: 512 } });
    expect(s.items[0].content).toBe("Once upon there was a time");
    expect(s.last).toMatchObject({ start: 9, end: 19, before: "Once upon a time" });
    expect(s.usage).toMatchObject({ tokensOut: 2 });
    expect(s.generating).toBe(false);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ content: "Once upon there was a time" }));
    useNotebooks.getState().undo();
    expect(useNotebooks.getState().items[0].content).toBe("Once upon a time");
    expect(useNotebooks.getState().last).toBeNull();
  });

  it("a user edit after generating drops the undo target", async () => {
    fakeHttpRoutes(() => ndjson("!"));
    await useNotebooks.getState().generate();
    expect(useNotebooks.getState().last).not.toBeNull();
    useNotebooks.getState().setContent("edited");
    expect(useNotebooks.getState().last).toBeNull();
    await useNotebooks.getState().flush();
  });

  it("reports server errors and keeps the text", async () => {
    fakeHttpRoutes(() => ({ status: 404, body: '{"error":"model \\"llama3\\" not found"}' }));
    await useNotebooks.getState().generate();
    expect(useNotebooks.getState().error).toMatch(/not found/);
    expect(useNotebooks.getState().items[0].content).toBe("Once upon a time");
    expect(useNotebooks.getState().last).toBeNull();
  });

  it("refuses providers without raw completion and empty prompts", async () => {
    useNotebooks.setState({ items: [nb({ providerId: "a", modelId: "claude" })] });
    await useNotebooks.getState().generate();
    expect(useNotebooks.getState().error).toMatch(/doesn't offer raw text completion/);
    useNotebooks.setState({ items: [nb({ content: "  " })], error: undefined });
    await useNotebooks.getState().generate();
    expect(useNotebooks.getState().error).toMatch(/Write something first/);
  });

  it("stores params and model choice, cleaning empty params", async () => {
    useNotebooks.getState().setParams({ temperature: 0.3, stop: [] });
    useNotebooks.getState().setModel("o", "mistral");
    expect(useNotebooks.getState().items[0]).toMatchObject({ params: { temperature: 0.3 }, modelId: "mistral" });
    useNotebooks.getState().setParams({});
    expect(useNotebooks.getState().items[0].params).toBeUndefined();
    await useNotebooks.getState().flush();
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it("remove closes the open notebook", async () => {
    await useNotebooks.getState().remove("n1");
    expect(api.delete).toHaveBeenCalledWith("n1");
    expect(useNotebooks.getState()).toMatchObject({ items: [], activeId: null });
  });
});
