import { vi } from "vitest";
import type { Conversation, Message, ProviderConfig } from "../engine/types";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  db: {
    listMessages: vi.fn(),
    appendMessage: vi.fn(),
    updateMessage: vi.fn(),
    deleteMessagesFrom: vi.fn(),
    setActiveLeaf: vi.fn(),
    deleteSubtree: vi.fn(),
    getConversation: vi.fn(),
    createConversation: vi.fn(),
    updateConversation: vi.fn(),
    listConversations: vi.fn(),
    deleteConversation: vi.fn(),
    searchConversations: vi.fn(),
  },
  secrets: { get: vi.fn() },
}));
vi.mock("../engine/runner", async (importOriginal) => ({ ...(await importOriginal<typeof import("../engine/runner")>()), runTurn: vi.fn() }));
vi.mock("../engine/slots", async (orig) => ({ ...(await orig<typeof import("../engine/slots")>()), prepareSlot: vi.fn(), saveSlot: vi.fn() }));
vi.mock("../engine/title", () => ({ generateTitle: vi.fn() }));
vi.mock("../engine/summarize", () => ({ summarizeMessages: vi.fn() }));
vi.mock("../engine/providers/openai", async (orig) => ({ ...(await orig<typeof import("../engine/providers/openai")>()), endReasoning: vi.fn() }));
vi.mock("../engine/providers", async (orig) => ({ ...(await orig<typeof import("../engine/providers")>()), getAdapter: vi.fn() }));

import { db, secrets } from "../engine/ipc";
import { reasoningBudgetNotice, runTurn, type RunnerDeps } from "../engine/runner";
import { generateTitle } from "../engine/title";
import { summarizeMessages } from "../engine/summarize";
import { endReasoning } from "../engine/providers/openai";
import { getAdapter } from "../engine/providers";
import { prepareSlot, saveSlot } from "../engine/slots";
import { useChat } from "./chat";
import { useConversations } from "./conversations";
import { useProviders } from "./providers";
import { useSettings } from "./settings";
import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";

const provider: ProviderConfig = {
  id: "p1",
  kind: "openai",
  name: "OpenAI",
  baseUrl: "http://x",
  hasApiKey: true,
  enabled: true,
  models: [{ id: "m1", tools: true, vision: true }],
};

const conv = (id: string): Conversation => ({
  id,
  title: "New chat",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p1",
  modelId: "m1",
  pinned: false,
  archived: false,
});

function scriptedRunTurn(text: string) {
  vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
    const m: Message = {
      id: "r1",
      parentId: deps.messages.at(-1)?.id,
      conversationId: deps.conv.id,
      role: "assistant",
      parts: [{ type: "text", text: "" }],
      createdAt: 5,
    };
    deps.onAssistant(m);
    (m.parts[0] as { text: string }).text = text;
    deps.onAssistant(m);
    await deps.persist(m);
    return m;
  });
}

beforeEach(() => {
  vi.mocked(db.listMessages).mockReset().mockResolvedValue([]);
  vi.mocked(db.appendMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.updateMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.deleteMessagesFrom).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.setActiveLeaf).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.deleteSubtree).mockReset().mockImplementation(async (_c, id) => [id]);
  vi.mocked(db.getConversation).mockReset().mockRejectedValue(new Error("not found"));
  vi.mocked(db.createConversation).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.updateConversation).mockReset().mockResolvedValue(undefined);
  vi.mocked(secrets.get).mockReset().mockResolvedValue("sk");
  vi.mocked(runTurn).mockReset();
  vi.mocked(generateTitle).mockReset().mockResolvedValue("Generated Title");
  vi.mocked(getAdapter).mockReset().mockReturnValue({ kind: "openai", listModels: vi.fn(), chat: vi.fn() });
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), defaultProviderId: "p1", defaultModelId: "m1" },
    loaded: true,
  });
  useProviders.setState({ providers: [provider], loaded: true });
  useConversations.setState({ items: [], loaded: true });
  useChat.setState({ activeId: null, messages: [], nodes: [], leafId: undefined, branches: {}, streaming: false, error: undefined, live: undefined });
});

/** Puts a conversation with these messages (all branches) on screen, showing `leafId`'s branch. */
function showTree(nodes: Message[], leafId?: string) {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  vi.mocked(db.listMessages).mockResolvedValue(nodes);
  vi.mocked(db.getConversation).mockResolvedValue({ ...conv("c1"), activeLeafId: leafId });
  return useChat.getState().open("c1");
}

const node = (id: string, role: Message["role"], parentId: string | undefined, createdAt: number, text = id): Message => ({
  id,
  conversationId: "c1",
  role,
  parts: [{ type: "text", text }],
  createdAt,
  ...(parentId ? { parentId } : {}),
});

test("send on an empty chat creates the conversation, persists the user message, runs the turn and titles it", async () => {
  scriptedRunTurn("Hello!");
  await useChat.getState().send("hi there", []);

  const state = useChat.getState();
  expect(state.activeId).not.toBeNull();
  expect(db.createConversation).toHaveBeenCalledTimes(1);
  expect(db.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "user", parts: [{ type: "text", text: "hi there" }] }));
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(state.messages[1].parts).toEqual([{ type: "text", text: "Hello!" }]);
  expect(state.streaming).toBe(false);

  const deps = vi.mocked(runTurn).mock.calls[0][0];
  expect(deps.apiKey).toBe("sk");
  expect(deps.cfg.id).toBe("p1");
  expect(deps.tools.map((t) => t.definition.name)).toContain("web_search");

  await vi.waitFor(() => expect(useConversations.getState().items[0].title).toBe("Generated Title"));
  expect(generateTitle).toHaveBeenCalledWith(expect.anything(), provider, "sk", "m1", "hi there", expect.any(AbortSignal), {
    numCtx: 8192,
    keepAlive: undefined,
  });
});

test("tool messages persisted by the runner are appended, and the assistant is appended once then updated", async () => {
  vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
    const a: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parentId: deps.messages.at(-1)?.id, parts: [], createdAt: 5 };
    deps.onAssistant(a);
    await deps.persist(a); // first persist → insert
    const t: Message = { id: "t1", conversationId: deps.conv.id, role: "tool", parentId: "a1", parts: [{ type: "tool_result", toolCallId: "c", name: "x", content: "r" }], createdAt: 6 };
    deps.onToolMessage(t);
    await deps.persist(t); // a different message → insert, never update
    a.parts.push({ type: "text", text: "final" });
    deps.onAssistant(a);
    await deps.persist(a); // second persist of the same message → update
    return a;
  });
  await useChat.getState().send("go", []);
  const appended = vi.mocked(db.appendMessage).mock.calls.map((c) => c[0].id);
  const updated = vi.mocked(db.updateMessage).mock.calls.map((c) => c[0].id);
  expect(appended).toContain("a1");
  expect(appended).toContain("t1");
  expect(updated).toContain("a1");
  expect(updated).not.toContain("t1");
  expect(useChat.getState().error).toBeUndefined();
  expect(useChat.getState().messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
});

test("send with attachments includes them in the user message parts", async () => {
  scriptedRunTurn("ok");
  await useChat.getState().send("see", [{ type: "image", mime: "image/png", data: "AAA" }]);
  expect(useChat.getState().messages[0].parts).toEqual([
    { type: "text", text: "see" },
    { type: "image", mime: "image/png", data: "AAA" },
  ]);
});

test("send without a usable provider sets an error instead of throwing", async () => {
  useProviders.setState({ providers: [], loaded: true });
  await useChat.getState().send("hi", []);
  expect(useChat.getState().error).toMatch(/provider/i);
  expect(runTurn).not.toHaveBeenCalled();
});

test("a failed user-message write rolls back the optimistic bubble", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  useChat.setState({ activeId: "c1", messages: [], nodes: [], leafId: undefined, streaming: false, error: undefined });
  vi.mocked(db.appendMessage).mockRejectedValueOnce(Object.assign(new Error("disk full"), { kind: "db" }));
  const ok = await useChat.getState().send("hi", []);
  expect(ok).toBe(false);
  expect(useChat.getState().messages).toHaveLength(0);
  expect(useChat.getState().error).toMatch(/disk full/);
});

test("a conversation whose model was removed falls back to a model the provider still lists", async () => {
  useProviders.setState({ providers: [{ ...provider, models: [{ id: "m2" }] }], loaded: true });
  useConversations.setState({ items: [{ ...conv("c1"), modelId: "m1" }], loaded: true });
  useChat.setState({ activeId: "c1", messages: [], nodes: [], leafId: undefined, streaming: false, error: undefined });
  scriptedRunTurn("ok");
  await useChat.getState().send("hi", []);
  expect(vi.mocked(runTurn).mock.calls[0][0].conv.modelId).toBe("m2");
  expect(useConversations.getState().find("c1")?.modelId).toBe("m2");
});

test("stop aborts the in-flight turn", async () => {
  let seenSignal: AbortSignal | undefined;
  vi.mocked(runTurn).mockImplementation(async (deps) => {
    seenSignal = deps.signal;
    await new Promise<void>((resolve) => deps.signal.addEventListener("abort", () => resolve()));
    return { id: "a", conversationId: deps.conv.id, role: "assistant", parts: [], createdAt: 1 };
  });
  const p = useChat.getState().send("hi", []);
  await vi.waitFor(() => expect(useChat.getState().streaming).toBe(true));
  useChat.getState().stop();
  await p;
  expect(seenSignal?.aborted).toBe(true);
  expect(useChat.getState().streaming).toBe(false);
});

test("a second send while the first user message is still being saved is refused", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  useChat.setState({ activeId: "c1", messages: [], nodes: [], leafId: undefined, streaming: false, error: undefined });
  let saved!: () => void;
  vi.mocked(db.appendMessage).mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
  scriptedRunTurn("ok");
  const first = useChat.getState().send("hi", []);
  // `streaming` is still false here (the run has not registered), so this is the window the guard must close.
  const second = await useChat.getState().send("again", []);
  expect(second).toBe(false);
  expect(runTurn).not.toHaveBeenCalled();
  saved();
  await first;
  expect(runTurn).toHaveBeenCalledTimes(1);
  const sentTexts = vi.mocked(db.appendMessage).mock.calls
    .map((c) => c[0])
    .filter((m) => m.role === "user")
    .map((m) => (m.parts[0] as { text: string }).text);
  expect(sentTexts).toEqual(["hi"]);
  expect(useChat.getState().streaming).toBe(false);
});

test("open loads messages for a conversation", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  vi.mocked(db.listMessages).mockResolvedValue([
    { id: "u", conversationId: "c1", role: "user", parts: [{ type: "text", text: "q" }], createdAt: 1 },
  ]);
  await useChat.getState().open("c1");
  expect(useChat.getState().activeId).toBe("c1");
  expect(useChat.getState().messages).toHaveLength(1);
});

test("a new chat in a project creates its conversation in that project on first send", async () => {
  scriptedRunTurn("Hello!");
  useChat.getState().newChat("proj1");
  expect(useChat.getState().draft).toEqual({ projectId: "proj1" });
  await useChat.getState().send("hi there", []);
  expect(db.createConversation).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj1" }));
  const id = useChat.getState().activeId!;
  expect(useConversations.getState().find(id)?.projectId).toBe("proj1");
  expect(vi.mocked(runTurn).mock.calls[0][0].conv.projectId).toBe("proj1");
  // a plain new chat is not in a project
  useChat.getState().newChat();
  expect(useChat.getState().draft).toEqual({});
});

test("newChat clears the active conversation", () => {
  useChat.setState({ activeId: "c1", messages: [{ id: "x", conversationId: "c1", role: "user", parts: [], createdAt: 1 }] });
  useChat.getState().newChat();
  expect(useChat.getState()).toMatchObject({ activeId: null, messages: [] });
});

test("togglePin marks a message 'keep in context' and persists it via updateMessage", async () => {
  const c = conv("c1");
  useConversations.setState({ items: [c] });
  const u: Message = { id: "u1", conversationId: "c1", role: "user", parts: [{ type: "text", text: "hi" }], createdAt: 1 };
  useChat.setState({ activeId: "c1", messages: [u], nodes: [u], leafId: "u1" });
  await useChat.getState().togglePin("u1");
  expect(useChat.getState().messages[0].meta).toEqual({ pinned: true });
  expect(db.updateMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: "u1", meta: { pinned: true } }));
  await useChat.getState().togglePin("u1");
  expect(useChat.getState().messages[0].meta).toBeUndefined();
  expect(db.updateMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: "u1", meta: undefined }));
});

test("the runner gets summarize/onSummary hooks; exact counting only for llama.cpp", async () => {
  scriptedRunTurn("ok");
  await useChat.getState().send("hi", []);
  const deps = vi.mocked(runTurn).mock.calls[0][0];
  expect(deps.countTokens).toBeUndefined();
  expect(deps.summarize).toBeTypeOf("function");
  await deps.onSummary?.({ text: "recap", throughId: "x", createdAt: 1 });
  expect(useConversations.getState().find(deps.conv.id)?.params?.contextSummary?.text).toBe("recap");

  useProviders.setState({ providers: [{ ...provider, flavor: "llamacpp" }] });
  useChat.getState().newChat();
  await useChat.getState().send("again", []);
  expect(vi.mocked(runTurn).mock.calls[1][0].countTokens).toBeTypeOf("function");
});

describe("Phase 3", () => {
  const small: ProviderConfig = { id: "p2", kind: "ollama", name: "Local", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "tiny" }] };

  test("the title is generated only after the reply has finished streaming", async () => {
    let release!: () => void;
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parts: [{ type: "text", text: "x" }], createdAt: 5 };
      deps.onAssistant(m);
      await new Promise<void>((r) => (release = r));
      return m;
    });
    const sending = useChat.getState().send("hello", []);
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(generateTitle).not.toHaveBeenCalled();
    release();
    await sending;
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalled());
  });

  test("titles and summaries use the background tasks model when one is set", async () => {
    useProviders.setState({ providers: [provider, small] });
    useSettings.setState({ settings: { ...useSettings.getState().settings, utilityModel: { providerId: "p2", modelId: "tiny" } } });
    scriptedRunTurn("ok");
    await useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalled());
    const [, titleCfg, titleKey, titleModel] = vi.mocked(generateTitle).mock.calls[0];
    expect(titleCfg.id).toBe("p2");
    expect(titleKey).toBeUndefined();
    expect(titleModel).toBe("tiny");

    vi.mocked(summarizeMessages).mockResolvedValue("sum");
    const deps = vi.mocked(runTurn).mock.calls[0][0];
    await deps.summarize!([], undefined, new AbortController().signal, 100);
    const target = vi.mocked(summarizeMessages).mock.calls[0][0];
    expect(target.cfg.id).toBe("p2");
    expect(target.modelId).toBe("tiny");
  });

  test("without a utility model the chat's own model (and num_ctx) does the summary", async () => {
    vi.mocked(summarizeMessages).mockResolvedValue("sum");
    scriptedRunTurn("ok");
    await useChat.getState().send("hi", []);
    const deps = vi.mocked(runTurn).mock.calls[0][0];
    await deps.summarize!([], undefined, new AbortController().signal, 100);
    const target = vi.mocked(summarizeMessages).mock.calls[0][0];
    expect(target).toMatchObject({ modelId: "m1", apiKey: "sk", params: { numCtx: 8192 } });
    expect(target.cfg.id).toBe("p1");
  });

  test("live state follows the runner and is cleared at the end; Answer now falls back to stop-then-continue when unsupported", async () => {
    const llama: ProviderConfig = { ...provider, id: "p1", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1", hasApiKey: false };
    useProviders.setState({ providers: [llama] });
    vi.mocked(endReasoning).mockResolvedValue("unsupported");
    let seen: unknown;
    let call = 0;
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      if (++call > 1) {
        const c: Message = { ...deps.continueFrom!, parts: [...deps.continueFrom!.parts, { type: "text", text: "Answer" }] };
        deps.onAssistant(c);
        return c;
      }
      const m: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parentId: deps.messages.at(-1)?.id, parts: [{ type: "reasoning", text: "hmm" }], createdAt: 5 };
      deps.onAssistant(m);
      deps.onLive?.({ completionId: "c-1", progress: { processed: 10, total: 40 } });
      seen = useChat.getState().live;
      await new Promise<void>((r) => deps.signal.addEventListener("abort", () => r()));
      return m;
    });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen).toMatchObject({ local: true, reasoningControl: true, completionId: "c-1", progress: { processed: 10, total: 40 } });
    await useChat.getState().answerNow();
    expect(endReasoning).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), undefined, "c-1", "m1");
    await sending;
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runTurn).mock.calls[1][0]).toMatchObject({ noThink: true, continueFrom: expect.objectContaining({ id: "a1" }) });
    expect(useChat.getState().live).toBeUndefined();
  });

  test("a passed reasoning budget presses Answer now; the stop-then-continue fallback keeps the budget notice", async () => {
    const llama: ProviderConfig = { ...provider, id: "p1", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1", hasApiKey: false };
    useProviders.setState({ providers: [llama] });
    vi.mocked(endReasoning).mockResolvedValue("unsupported");
    let call = 0;
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      if (++call > 1) {
        const c: Message = { ...deps.continueFrom!, parts: [...deps.continueFrom!.parts, { type: "text", text: "Answer" }] };
        deps.onAssistant(c);
        return c;
      }
      const m: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parentId: deps.messages.at(-1)?.id, parts: [{ type: "reasoning", text: "hmm" }], createdAt: 5 };
      deps.onAssistant(m);
      deps.onLive?.({ completionId: "c-1" });
      deps.onReasoningBudget?.(500);
      await new Promise<void>((r) => deps.signal.addEventListener("abort", () => r()));
      return m;
    });
    await useChat.getState().send("hi", []);
    expect(endReasoning).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), undefined, "c-1", "m1");
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runTurn).mock.calls[1][0]).toMatchObject({ noThink: true, notices: [reasoningBudgetNotice(500)] });
  });

  test("a chat switch while the user message is being saved doesn't run on the other chat's messages", async () => {
    await showTree([node("x1", "user", undefined, 1)], "x1");
    useConversations.setState({ items: [conv("c1"), conv("c2")], loaded: true });
    let saved!: () => void;
    vi.mocked(db.appendMessage).mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
    scriptedRunTurn("ok");
    const sending = useChat.getState().send("hi", []);
    vi.mocked(db.listMessages).mockResolvedValue([{ ...node("y1", "user", undefined, 1), conversationId: "c2" }]);
    await useChat.getState().open("c2");
    saved();
    await sending;
    expect(runTurn).not.toHaveBeenCalled();
    expect(db.setActiveLeaf).not.toHaveBeenCalledWith("c2", expect.anything());
  });

  test("the run is registered before its first await: Stop during setup cancels it, a second regenerate is ignored", async () => {
    await showTree([node("u1", "user", undefined, 1), node("a1", "assistant", "u1", 2)], "a1");
    let key!: (v: string) => void;
    vi.mocked(secrets.get).mockImplementationOnce(() => new Promise<string>((r) => (key = r)));
    scriptedRunTurn("again");
    const first = useChat.getState().regenerate("a1");
    expect(useChat.getState().streaming).toBe(true);
    const second = useChat.getState().regenerate("a1");
    useChat.getState().stop();
    key("sk");
    await Promise.all([first, second]);
    expect(runTurn).not.toHaveBeenCalled();
    expect(useChat.getState().streaming).toBe(false);
  });
});

describe("Phase 4: branching, continue, prefill", () => {
  // u1 → a1 → u2 → a2   (a1b: an older regeneration of a1)
  const base = () => [
    node("u1", "user", undefined, 1),
    node("a1", "assistant", "u1", 2),
    node("a1b", "assistant", "u1", 3),
    node("u2", "user", "a1", 4),
    node("a2", "assistant", "u2", 5),
  ];

  test("open shows the stored branch; messages = active path, nodes = everything", async () => {
    await showTree(base(), "a2");
    const s = useChat.getState();
    expect(s.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(s.nodes).toHaveLength(5);
    expect(s.leafId).toBe("a2");
    expect(s.branches).toEqual({ a1: { index: 0, count: 2, ids: ["a1", "a1b"] } });
  });

  test("open without a stored leaf shows the latest activity", async () => {
    await showTree(base(), undefined);
    expect(useChat.getState().messages.map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
    await showTree([...base(), node("a1c", "assistant", "u1", 9)], "deleted-id");
    expect(useChat.getState().leafId).toBe("a1c");
  });

  test("send appends below the active leaf and persists the new leaf", async () => {
    await showTree(base(), "a1b");
    scriptedRunTurn("reply");
    await useChat.getState().send("follow-up", []);
    const user = vi.mocked(db.appendMessage).mock.calls[0][0];
    expect(user.parentId).toBe("a1b");
    expect(vi.mocked(runTurn).mock.calls[0][0].messages.map((m) => m.id)).toEqual(["u1", "a1b", user.id]);
    expect(db.setActiveLeaf).toHaveBeenCalledWith("c1", user.id);
    // the runner's reply (scripted id r1) is upserted as the new leaf
    expect(db.setActiveLeaf).toHaveBeenLastCalledWith("c1", "r1");
  });

  test("regenerate keeps the old reply and runs a sibling from the prompting user message", async () => {
    await showTree(base(), "a2");
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: "a2b", conversationId: "c1", role: "assistant", parentId: deps.messages.at(-1)!.id, parts: [{ type: "text", text: "new" }], createdAt: 10 };
      deps.onAssistant(m);
      await deps.persist(m);
      return m;
    });
    await useChat.getState().regenerate("a2", { prefill: "Well," });
    expect(db.deleteMessagesFrom).not.toHaveBeenCalled();
    expect(db.deleteSubtree).not.toHaveBeenCalled();
    const deps = vi.mocked(runTurn).mock.calls[0][0];
    expect(deps.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
    expect(deps.prefill).toBeUndefined(); // the OpenAI test provider is hosted (generic): no prefill
    const s = useChat.getState();
    expect(s.nodes.map((m) => m.id)).toContain("a2");
    expect(s.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2b"]);
    expect(s.branches.a2b).toEqual({ index: 1, count: 2, ids: ["a2", "a2b"] });
  });

  test("regenerate after a tool loop re-runs from the user message", async () => {
    const nodes = [node("u1", "user", undefined, 1), node("a1", "assistant", "u1", 2), node("t1", "tool", "a1", 3)];
    await showTree(nodes, "t1");
    scriptedRunTurn("again");
    await useChat.getState().regenerate("a1");
    expect(vi.mocked(runTurn).mock.calls[0][0].messages.map((m) => m.id)).toEqual(["u1"]);
  });

  test("Retry on an empty failed reply replaces it instead of branching", async () => {
    const failed: Message = { ...node("a1", "assistant", "u1", 2), parts: [], meta: { error: "boom" } };
    await showTree([node("u1", "user", undefined, 1), failed], "a1");
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: "a9", conversationId: "c1", role: "assistant", parentId: "u1", parts: [{ type: "text", text: "ok" }], createdAt: 10 };
      deps.onAssistant(m);
      return m;
    });
    await useChat.getState().regenerate("a1");
    expect(db.deleteSubtree).toHaveBeenCalledWith("c1", "a1");
    expect(useChat.getState().nodes.map((m) => m.id)).toEqual(["u1", "a9"]);
  });

  test("edit adds a sibling user message (attachments kept) and replies to it; the old branch stays", async () => {
    const u2: Message = { ...node("u2", "user", "a1", 4), parts: [{ type: "text", text: "q" }, { type: "image", mime: "image/png", data: "A" }] };
    await showTree([...base().filter((m) => m.id !== "u2"), u2], "a2");
    scriptedRunTurn("answer2");
    await useChat.getState().edit("u2", "q2");
    const sibling = vi.mocked(db.appendMessage).mock.calls[0][0];
    expect(sibling).toMatchObject({ role: "user", parentId: "a1", parts: [{ type: "text", text: "q2" }, { type: "image", mime: "image/png", data: "A" }] });
    expect(sibling.id).not.toBe("u2");
    expect(vi.mocked(runTurn).mock.calls[0][0].messages.map((m) => m.id)).toEqual(["u1", "a1", sibling.id]);
    const s = useChat.getState();
    expect(s.nodes.some((m) => m.id === "a2")).toBe(true);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(s.branches[sibling.id]).toMatchObject({ index: 1, count: 2 });
  });

  test("edit of the first message makes a second root", async () => {
    await showTree(base(), "a2");
    scriptedRunTurn("x");
    await useChat.getState().edit("u1", "again");
    const sibling = vi.mocked(db.appendMessage).mock.calls[0][0];
    expect(sibling.parentId).toBeUndefined();
    expect(vi.mocked(runTurn).mock.calls[0][0].messages.map((m) => m.id)).toEqual([sibling.id]);
    expect(useChat.getState().branches[sibling.id]).toMatchObject({ index: 1, count: 2 });
  });

  test("switchBranch moves to the sibling's latest leaf and persists it", async () => {
    await showTree(base(), "a2");
    await useChat.getState().switchBranch("a1", 1);
    expect(useChat.getState().messages.map((m) => m.id)).toEqual(["u1", "a1b"]);
    expect(db.setActiveLeaf).toHaveBeenLastCalledWith("c1", "a1b");
    await useChat.getState().switchBranch("a1b", -1);
    expect(useChat.getState().messages.map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
    await useChat.getState().switchBranch("a1", "a1b");
    expect(useChat.getState().leafId).toBe("a1b");
    // out of range / not a sibling: nothing happens
    await useChat.getState().switchBranch("a1b", 1);
    await useChat.getState().switchBranch("a1b", "u2");
    expect(useChat.getState().leafId).toBe("a1b");
  });

  test("switchBranch and deleteBranch are ignored while streaming", async () => {
    await showTree(base(), "a2");
    useChat.setState({ streaming: true });
    await useChat.getState().switchBranch("a1", 1);
    await useChat.getState().deleteBranch("a1");
    expect(useChat.getState().leafId).toBe("a2");
    expect(db.deleteSubtree).not.toHaveBeenCalled();
  });

  test("deleteBranch removes the subtree and lands on a neighbouring branch", async () => {
    await showTree(base(), "a2");
    await useChat.getState().deleteBranch("a1");
    expect(db.deleteSubtree).toHaveBeenCalledWith("c1", "a1");
    const s = useChat.getState();
    expect(s.nodes.map((m) => m.id)).toEqual(["u1", "a1b"]);
    expect(s.messages.map((m) => m.id)).toEqual(["u1", "a1b"]);
    expect(s.branches).toEqual({});
    expect(db.setActiveLeaf).toHaveBeenLastCalledWith("c1", "a1b");
  });

  test("deleting a branch that is not shown keeps the current view", async () => {
    await showTree(base(), "a2");
    await useChat.getState().deleteBranch("a1b");
    expect(useChat.getState().leafId).toBe("a2");
    expect(db.setActiveLeaf).not.toHaveBeenCalled();
  });

  describe("continue and prefill (llama.cpp)", () => {
    const llama: ProviderConfig = { ...provider, flavor: "llamacpp", baseUrl: "http://localhost:8080/v1", hasApiKey: false };
    beforeEach(() => useProviders.setState({ providers: [llama] }));

    test("continueMessage continues the leaf reply in place", async () => {
      const partial: Message = { ...node("a2", "assistant", "u2", 5, "Once upon"), meta: { finishReason: "length" } };
      await showTree([...base().filter((m) => m.id !== "a2"), partial], "a2");
      vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
        const m = { ...deps.continueFrom!, parts: [{ type: "text" as const, text: "Once upon a time" }] };
        deps.onAssistant(m);
        await deps.persist(m);
        return m;
      });
      await useChat.getState().continueMessage("a2");
      const deps = vi.mocked(runTurn).mock.calls[0][0];
      expect(deps.continueFrom?.id).toBe("a2");
      expect(deps.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
      // already stored: updated, never inserted again
      expect(db.appendMessage).not.toHaveBeenCalled();
      expect(db.updateMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "a2" }));
      expect(useChat.getState().messages.at(-1)?.parts).toEqual([{ type: "text", text: "Once upon a time" }]);
      expect(useChat.getState().nodes).toHaveLength(5);
    });

    test("continueMessage refuses replies that are not the leaf, and hosted providers", async () => {
      await showTree(base(), "a2");
      await useChat.getState().continueMessage("a1");
      useProviders.setState({ providers: [provider] });
      await useChat.getState().continueMessage("a2");
      expect(runTurn).not.toHaveBeenCalled();
    });

    test("send passes the 'Start reply with…' prefill to the runner", async () => {
      scriptedRunTurn("ok");
      await useChat.getState().send("write a poem", [], { prefill: "Roses are red" });
      expect(vi.mocked(runTurn).mock.calls[0][0].prefill).toBe("Roses are red");
    });

    test("Answer now without reasoning control stops the stream, then continues without thinking", async () => {
      let call = 0;
      vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
        call++;
        if (call === 1) {
          const m: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parentId: deps.messages.at(-1)!.id, parts: [{ type: "reasoning", text: "hmm" }], createdAt: 5 };
          deps.onAssistant(m);
          await new Promise<void>((r) => deps.signal.addEventListener("abort", () => r()));
          m.meta = { finishReason: "aborted" };
          await deps.persist(m);
          return m;
        }
        const m = { ...deps.continueFrom!, parts: [...deps.continueFrom!.parts, { type: "text" as const, text: "Answer" }] };
        deps.onAssistant(m);
        await deps.persist(m);
        return m;
      });
      // Ollama: no reasoning control, can continue
      const ollama: ProviderConfig = { id: "p1", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "m1", reasoning: true }] };
      useProviders.setState({ providers: [ollama] });
      const sending = useChat.getState().send("why?", []);
      await vi.waitFor(() => expect(useChat.getState().live).toBeDefined());
      expect(useChat.getState().live).toMatchObject({ reasoningControl: false, canContinue: true });
      await useChat.getState().answerNow();
      await sending;
      expect(runTurn).toHaveBeenCalledTimes(2);
      const second = vi.mocked(runTurn).mock.calls[1][0];
      expect(second.continueFrom?.id).toBe("a1");
      expect(second.noThink).toBe(true);
      expect(useChat.getState().messages.at(-1)?.parts).toEqual([
        { type: "reasoning", text: "hmm" },
        { type: "text", text: "Answer" },
      ]);
      expect(useChat.getState().streaming).toBe(false);
    });
  });

  test("target override runs another model without changing the chat's", async () => {
    const other: ProviderConfig = { ...provider, id: "p9", models: [{ id: "big" }] };
    useProviders.setState({ providers: [provider, other] });
    await showTree(base(), "a2");
    scriptedRunTurn("x");
    await useChat.getState().regenerate("a2", { target: { providerId: "p9", modelId: "big" } });
    const deps = vi.mocked(runTurn).mock.calls[0][0];
    expect(deps.cfg.id).toBe("p9");
    expect(deps.conv.modelId).toBe("big");
    expect(useConversations.getState().find("c1")?.modelId).toBe("m1");
  });
});

describe("Phase 8: per-chat tools, llama.cpp slots", () => {
  test("the runner gets the chat's own tool selection", async () => {
    scriptedRunTurn("ok");
    useConversations.setState({ items: [{ ...conv("c1"), params: { tools: { webSearch: false } } }], loaded: true });
    await useChat.getState().open("c1");
    await useChat.getState().send("hi", []);
    const names = vi.mocked(runTurn).mock.calls[0][0].tools.map((t) => t.definition.name);
    expect(names).not.toContain("web_search");
    expect(names).toContain("calculator");
  });

  test("slot persistence: opt-in, llama.cpp only; the slot goes to the runner and the chat is saved when left", async () => {
    scriptedRunTurn("ok");
    vi.mocked(prepareSlot).mockReset().mockResolvedValue(1);
    vi.mocked(saveSlot).mockReset().mockResolvedValue(undefined);
    const llama = { ...provider, flavor: "llamacpp" as const, hasApiKey: false };
    useProviders.setState({ providers: [llama] });
    useConversations.setState({ items: [conv("c1"), conv("c2")], loaded: true });

    await useChat.getState().open("c1");
    await useChat.getState().send("hi", []);
    expect(prepareSlot).not.toHaveBeenCalled(); // setting off
    expect(vi.mocked(runTurn).mock.calls[0][0].idSlot).toBeUndefined();

    await useSettings.getState().update({ llamacppSlotCache: true });
    await useChat.getState().send("again", []);
    expect(prepareSlot).toHaveBeenCalledWith(llama, undefined, "c1", expect.any(String));
    expect(vi.mocked(runTurn).mock.calls[1][0].idSlot).toBe(1);

    await useChat.getState().open("c1"); // same chat: nothing to save
    expect(saveSlot).not.toHaveBeenCalled();
    await useChat.getState().open("c2");
    expect(saveSlot).toHaveBeenCalledWith(llama, undefined, "c1", expect.any(String));
    useChat.getState().newChat();
    expect(saveSlot).toHaveBeenCalledTimes(1);
  });

  test("a failing slot request never blocks the reply", async () => {
    scriptedRunTurn("ok");
    vi.mocked(prepareSlot).mockReset().mockRejectedValue(new Error("down"));
    useProviders.setState({ providers: [{ ...provider, flavor: "llamacpp" }] });
    await useSettings.getState().update({ llamacppSlotCache: true });
    await useChat.getState().send("hi", []);
    expect(vi.mocked(runTurn).mock.calls[0][0].idSlot).toBeUndefined();
    expect(useChat.getState().messages.at(-1)?.parts).toEqual([{ type: "text", text: "ok" }]);
  });
});

describe("Phase 9: compare mode", () => {
  const anthropic: ProviderConfig = {
    id: "pa",
    kind: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    hasApiKey: false,
    enabled: true,
    models: [{ id: "claude" }],
  };
  const gemini: ProviderConfig = {
    id: "pg",
    kind: "gemini",
    name: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    hasApiKey: false,
    enabled: true,
    models: [{ id: "gem" }],
  };
  const ollama: ProviderConfig = {
    id: "po",
    kind: "ollama",
    name: "Ollama",
    baseUrl: "http://localhost:11434",
    hasApiKey: false,
    enabled: true,
    models: [{ id: "llama3" }, { id: "qwen3" }],
  };

  beforeEach(() => {
    useChat.setState({ liveById: {}, comparing: undefined });
    useProviders.setState({ providers: [provider, anthropic, gemini, ollama], loaded: true });
  });

  /** Opens chat c1 (no messages) with these settings. */
  async function openChat(c: Partial<Conversation>) {
    useConversations.setState({ items: [{ ...conv("c1"), ...c }], loaded: true });
    await useChat.getState().open("c1");
  }

  /** runTurn mock: each run creates reply `r-<model>` at once and finishes when released (or stopped). */
  function gatedRunTurn() {
    const started: RunnerDeps[] = [];
    const gates = new Map<string, () => void>();
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      started.push(deps);
      const m: Message = {
        id: `r-${deps.conv.modelId}`,
        parentId: deps.messages.at(-1)?.id,
        conversationId: deps.conv.id,
        role: "assistant",
        parts: [{ type: "text", text: "" }],
        createdAt: 10 + started.length,
        meta: { ...deps.meta, model: deps.conv.modelId },
      };
      deps.onAssistant(m);
      await new Promise<void>((resolve) => {
        gates.set(deps.conv.modelId, resolve);
        deps.signal.addEventListener("abort", () => resolve());
      });
      (m.parts[0] as { text: string }).text = deps.signal.aborted ? "partial" : `answer from ${deps.conv.modelId}`;
      m.meta = { ...m.meta, finishReason: deps.signal.aborted ? "aborted" : "stop" };
      deps.onAssistant(m);
      await deps.persist(m);
      return m;
    });
    return { started, release: (model: string) => gates.get(model)?.() };
  }

  const savedLeaves = () => vi.mocked(db.setActiveLeaf).mock.calls.map((c) => c[1]);

  test("hosted models stream in parallel as sibling replies; the leaf stays on the chat's own reply", async () => {
    const { started, release } = gatedRunTurn();
    await openChat({
      params: {
        numCtx: 32768,
        compare: [
          { providerId: "pa", modelId: "claude" },
          { providerId: "pg", modelId: "gem" },
        ],
      },
    });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(started).toHaveLength(3));

    let s = useChat.getState();
    expect(s.streaming).toBe(true);
    const user = s.nodes.find((m) => m.role === "user")!;
    const replies = s.nodes.filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.id).sort()).toEqual(["r-claude", "r-gem", "r-m1"]);
    expect(replies.every((m) => m.parentId === user.id)).toBe(true);
    const group = replies[0].meta?.compareGroup;
    expect(group).toBeTruthy();
    expect(replies.every((m) => m.meta?.compareGroup === group)).toBe(true);
    expect(s.leafId).toBe("r-m1");
    expect(s.messages.map((m) => m.id)).toEqual([user.id, "r-m1"]);
    expect(Object.keys(s.liveById).sort()).toEqual(["r-claude", "r-gem", "r-m1"]);
    expect(s.comparing).toMatchObject({ groupId: group, anchorId: user.id });
    expect(s.comparing!.runs.map((r) => [r.modelId, r.messageId])).toEqual([
      ["m1", "r-m1"],
      ["claude", "r-claude"],
      ["gem", "r-gem"],
    ]);

    // One run finishing leaves the others streaming; nothing runs in the background yet.
    release("claude");
    await vi.waitFor(() => expect(useChat.getState().liveById["r-claude"]).toBeUndefined());
    s = useChat.getState();
    expect(s.streaming).toBe(true);
    expect(s.nodes.find((m) => m.id === "r-claude")!.parts).toEqual([{ type: "text", text: "answer from claude" }]);
    expect(generateTitle).not.toHaveBeenCalled();

    release("m1");
    release("gem");
    await sending;
    s = useChat.getState();
    expect(s.streaming).toBe(false);
    expect(s.comparing).toBeUndefined();
    expect(s.liveById).toEqual({});
    expect(s.leafId).toBe("r-m1");
    expect(s.branches["r-m1"]).toMatchObject({ count: 3 });
    expect(savedLeaves()).not.toContain("r-claude");
    expect(savedLeaves()).not.toContain("r-gem");
    expect(savedLeaves().at(-1)).toBe("r-m1");
    // Title generation runs once, after every reply finished.
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledTimes(1));

    // Each compared model runs on its own provider with its own context window; one summary per send.
    const byModel = Object.fromEntries(started.map((d) => [d.conv.modelId, d]));
    expect(byModel.claude.cfg.id).toBe("pa");
    expect(byModel.gem.cfg.id).toBe("pg");
    expect(byModel.m1.conv.params?.numCtx).toBe(32768);
    expect(byModel.claude.conv.params?.numCtx).toBeUndefined();
    expect(byModel.m1.summarize).toBeTypeOf("function");
    expect(byModel.claude.summarize).toBeUndefined();
    // The chat's own model is unchanged.
    expect(useConversations.getState().find("c1")).toMatchObject({ providerId: "p1", modelId: "m1" });
  });

  test("local models on the same host run one after another; others in parallel", async () => {
    const { started, release } = gatedRunTurn();
    await openChat({
      providerId: "po",
      modelId: "llama3",
      params: {
        compare: [
          { providerId: "po", modelId: "qwen3" },
          { providerId: "pa", modelId: "claude" },
        ],
      },
    });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(started.map((d) => d.conv.modelId).sort()).toEqual(["claude", "llama3"]));
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toHaveLength(2); // qwen3 waits for llama3 (same Ollama host)
    expect(useChat.getState().comparing!.runs.find((r) => r.modelId === "qwen3")!.messageId).toBeUndefined();

    release("llama3");
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started[2].conv.modelId).toBe("qwen3");
    release("qwen3");
    release("claude");
    await sending;
    expect(useChat.getState().leafId).toBe("r-llama3");
    expect(useChat.getState().streaming).toBe(false);
  });

  test("stop aborts every running reply and drops the queued ones", async () => {
    const { started } = gatedRunTurn();
    await openChat({
      providerId: "po",
      modelId: "llama3",
      params: {
        compare: [
          { providerId: "po", modelId: "qwen3" },
          { providerId: "pa", modelId: "claude" },
        ],
      },
    });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    useChat.getState().stop();
    await sending;
    expect(started.every((d) => d.signal.aborted)).toBe(true);
    expect(started).toHaveLength(2); // qwen3 never started
    const s = useChat.getState();
    expect(s.streaming).toBe(false);
    expect(s.nodes.filter((m) => m.role === "assistant").map((m) => m.meta?.finishReason)).toEqual(["aborted", "aborted"]);
  });

  test("a compared reply's tool loop chains under it without moving the leaf; Keep this one shows its branch", async () => {
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const id = `r-${deps.conv.modelId}`;
      const m: Message = {
        id,
        parentId: deps.messages.at(-1)?.id,
        conversationId: deps.conv.id,
        role: "assistant",
        parts: [],
        createdAt: 10,
        meta: { ...deps.meta, model: deps.conv.modelId },
      };
      deps.onAssistant(m);
      if (deps.conv.modelId === "claude") {
        m.parts.push({ type: "tool_call", id: "t1", name: "calculator", args: {}, status: "done", result: "2" });
        deps.onAssistant(m);
        const tool: Message = {
          id: "tool-claude",
          conversationId: deps.conv.id,
          role: "tool",
          parentId: id,
          createdAt: 20,
          parts: [{ type: "tool_result", toolCallId: "t1", name: "calculator", content: "2" }],
        };
        deps.onToolMessage(tool);
        await deps.persist(tool);
      }
      m.parts.push({ type: "text", text: "done" });
      deps.onAssistant(m);
      await deps.persist(m);
      return m;
    });
    await openChat({ params: { compare: [{ providerId: "pa", modelId: "claude" }] } });
    await useChat.getState().send("hi", []);

    let s = useChat.getState();
    const user = s.nodes.find((m) => m.role === "user")!;
    expect(s.nodes.find((m) => m.id === "tool-claude")?.parentId).toBe("r-claude");
    expect(s.leafId).toBe("r-m1");
    expect(s.messages.map((m) => m.id)).toEqual([user.id, "r-m1"]);
    expect(savedLeaves()).not.toContain("tool-claude");

    vi.mocked(db.updateMessage).mockClear();
    await useChat.getState().keepReply("r-claude");
    s = useChat.getState();
    expect(s.leafId).toBe("tool-claude");
    expect(s.messages.map((m) => m.id)).toEqual([user.id, "r-claude", "tool-claude"]);
    expect(s.nodes.find((m) => m.id === "r-claude")!.meta?.compareKept).toBe(true);
    expect(db.updateMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "r-claude", meta: expect.objectContaining({ compareKept: true }) }));
    expect(savedLeaves().at(-1)).toBe("tool-claude");
    expect(s.branches["r-claude"]).toMatchObject({ count: 2 });
  });

  test("regenerating a compare column asks that column's model again, in the same group, without moving the leaf", async () => {
    const u = { ...node("u1", "user", undefined, 1) };
    const mine = { ...node("r-m1", "assistant", "u1", 2), meta: { compareGroup: "g1", model: "m1", provider: "OpenAI" } };
    const theirs = { ...node("r-claude", "assistant", "u1", 3), meta: { compareGroup: "g1", model: "claude", provider: "Anthropic" } };
    await showTree([u, mine, theirs], "r-m1");
    let n = 0;
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: `again-${++n}`, parentId: deps.messages.at(-1)?.id, conversationId: deps.conv.id, role: "assistant", parts: [{ type: "text", text: "x" }], createdAt: 9, meta: { ...deps.meta, model: deps.conv.modelId } };
      deps.onAssistant(m);
      await deps.persist(m);
      return m;
    });
    await useChat.getState().regenerateCompared("r-claude");
    const deps = vi.mocked(runTurn).mock.calls[0][0];
    expect(deps.cfg.id).toBe("pa");
    expect(deps.conv.modelId).toBe("claude");
    expect(deps.meta).toEqual({ compareGroup: "g1" });
    expect(deps.messages.map((m) => m.id)).toEqual(["u1"]);
    expect(useChat.getState().leafId).toBe("r-m1");
    expect(useChat.getState().nodes.find((m) => m.id === "again-1")?.parentId).toBe("u1");
  });

  test("Answer now targets the reply it was pressed on", async () => {
    const { started, release } = gatedRunTurn();
    vi.mocked(endReasoning).mockReset().mockResolvedValue("ok");
    const llama: ProviderConfig = { ...provider, id: "pl", flavor: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "q" }] };
    useProviders.setState({ providers: [provider, anthropic, llama] });
    await openChat({ params: { compare: [{ providerId: "pl", modelId: "q" }] } });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started.find((d) => d.conv.modelId === "q")!.onLive?.({ completionId: "cmp-1" });
    await useChat.getState().answerNow("r-q");
    expect(endReasoning).toHaveBeenCalledWith(llama, "sk", "cmp-1", "q");
    expect(useChat.getState().liveById["r-q"].answerNowSent).toBe(true);
    expect(useChat.getState().live?.answerNowSent).toBeFalsy();
    release("m1");
    release("q");
    await sending;
  });
});

describe("file access", () => {
  /** A reply whose runner asks for file access, then reports the answer. */
  function askingRunTurn(onDecision: (d: string) => void) {
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: "fa1", conversationId: deps.conv.id, role: "assistant", parentId: deps.messages.at(-1)?.id, parts: [], createdAt: 5 };
      deps.onAssistant(m);
      const d = await deps.requestFileAccess!({ callId: "c1", tools: ["read_file"], paths: ["a.pdf"] }, deps.signal);
      if (d === "chat") deps.onFileAccessGranted?.();
      onDecision(d);
      return m;
    });
  }

  test("the request shows in the reply's live state and answerFileAccess resolves it", async () => {
    let decided: string | undefined;
    askingRunTurn((d) => (decided = d));
    const sending = useChat.getState().send("what's in a.pdf?", []);
    await vi.waitFor(() => expect(useChat.getState().liveById.fa1?.fileAccess).toEqual({ callId: "c1", tools: ["read_file"], paths: ["a.pdf"] }));
    useChat.getState().answerFileAccess("fa1", "once");
    await sending;
    expect(decided).toBe("once");
  });

  test("'Allow for this chat' saves fileAccess on the conversation", async () => {
    askingRunTurn(() => {});
    const sending = useChat.getState().send("read it", []);
    await vi.waitFor(() => expect(useChat.getState().liveById.fa1?.fileAccess).toBeDefined());
    useChat.getState().answerFileAccess("fa1", "chat");
    await sending;
    const id = useChat.getState().activeId!;
    await vi.waitFor(() => expect(useConversations.getState().find(id)?.params?.fileAccess).toBe("allow"));
  });

  test("stop while the question is open denies it and ends the reply", async () => {
    let decided: string | undefined;
    askingRunTurn((d) => (decided = d));
    const sending = useChat.getState().send("read it", []);
    await vi.waitFor(() => expect(useChat.getState().liveById.fa1?.fileAccess).toBeDefined());
    useChat.getState().stop();
    await sending;
    expect(decided).toBe("deny");
    expect(useChat.getState().streaming).toBe(false);
  });
});
