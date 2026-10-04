import { vi } from "vitest";
import type { Conversation, Message, ProviderConfig } from "../engine/types";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  db: {
    listMessages: vi.fn(),
    appendMessage: vi.fn(),
    updateMessage: vi.fn(),
    deleteMessagesFrom: vi.fn(),
    createConversation: vi.fn(),
    updateConversation: vi.fn(),
    listConversations: vi.fn(),
    deleteConversation: vi.fn(),
    searchConversations: vi.fn(),
  },
  secrets: { get: vi.fn() },
}));
vi.mock("../engine/runner", () => ({ runTurn: vi.fn() }));
vi.mock("../engine/title", () => ({ generateTitle: vi.fn() }));
vi.mock("../engine/summarize", () => ({ summarizeMessages: vi.fn() }));
vi.mock("../engine/providers/openai", async (orig) => ({ ...(await orig<typeof import("../engine/providers/openai")>()), endReasoning: vi.fn() }));
vi.mock("../engine/providers", async (orig) => ({ ...(await orig<typeof import("../engine/providers")>()), getAdapter: vi.fn() }));

import { db, secrets } from "../engine/ipc";
import { runTurn, type RunnerDeps } from "../engine/runner";
import { generateTitle } from "../engine/title";
import { summarizeMessages } from "../engine/summarize";
import { endReasoning } from "../engine/providers/openai";
import { getAdapter } from "../engine/providers";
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
      id: "a1",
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
  useChat.setState({ activeId: null, messages: [], streaming: false, error: undefined });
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
    const a: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parts: [], createdAt: 5 };
    deps.onAssistant(a);
    await deps.persist(a); // first persist → insert
    const t: Message = { id: "t1", conversationId: deps.conv.id, role: "tool", parts: [{ type: "tool_result", toolCallId: "c", name: "x", content: "r" }], createdAt: 6 };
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

test("open loads messages for a conversation", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  vi.mocked(db.listMessages).mockResolvedValue([
    { id: "u", conversationId: "c1", role: "user", parts: [{ type: "text", text: "q" }], createdAt: 1 },
  ]);
  await useChat.getState().open("c1");
  expect(useChat.getState().activeId).toBe("c1");
  expect(useChat.getState().messages).toHaveLength(1);
});

test("regenerate deletes from the assistant message onward and re-runs", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  useChat.setState({
    activeId: "c1",
    messages: [
      { id: "u1", conversationId: "c1", role: "user", parts: [{ type: "text", text: "q" }], createdAt: 1 },
      { id: "a1", conversationId: "c1", role: "assistant", parts: [{ type: "text", text: "old" }], createdAt: 2 },
    ],
  });
  scriptedRunTurn("new");
  await useChat.getState().regenerate("a1");
  expect(db.deleteMessagesFrom).toHaveBeenCalledWith("c1", "a1");
  const msgs = useChat.getState().messages;
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(msgs[1].parts).toEqual([{ type: "text", text: "new" }]);
  expect(vi.mocked(runTurn).mock.calls[0][0].messages.map((m) => m.id)).toEqual(["u1"]);
});

test("edit replaces the user message text, drops later messages and re-runs", async () => {
  useConversations.setState({ items: [conv("c1")], loaded: true });
  useChat.setState({
    activeId: "c1",
    messages: [
      { id: "u1", conversationId: "c1", role: "user", parts: [{ type: "text", text: "q" }, { type: "image", mime: "image/png", data: "A" }], createdAt: 1 },
      { id: "a1", conversationId: "c1", role: "assistant", parts: [{ type: "text", text: "old" }], createdAt: 2 },
    ],
  });
  scriptedRunTurn("answer2");
  await useChat.getState().edit("u1", "q2");
  expect(db.deleteMessagesFrom).toHaveBeenCalledWith("c1", "u1");
  const msgs = useChat.getState().messages;
  expect(msgs[0].parts).toEqual([{ type: "text", text: "q2" }, { type: "image", mime: "image/png", data: "A" }]);
  expect(db.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "user", parts: msgs[0].parts }));
  expect(msgs[1].parts).toEqual([{ type: "text", text: "answer2" }]);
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
  useChat.setState({ activeId: "c1", messages: [u] });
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

  test("live state follows the runner and is cleared at the end; Answer now hides when unsupported", async () => {
    const llama: ProviderConfig = { ...provider, id: "p1", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1", hasApiKey: false };
    useProviders.setState({ providers: [llama] });
    vi.mocked(endReasoning).mockResolvedValue("unsupported");
    let seen: unknown;
    let release!: () => void;
    vi.mocked(runTurn).mockImplementation(async (deps: RunnerDeps) => {
      const m: Message = { id: "a1", conversationId: deps.conv.id, role: "assistant", parts: [], createdAt: 5 };
      deps.onAssistant(m);
      deps.onLive?.({ completionId: "c-1", progress: { processed: 10, total: 40 } });
      seen = useChat.getState().live;
      await new Promise<void>((r) => (release = r));
      return m;
    });
    const sending = useChat.getState().send("hi", []);
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen).toMatchObject({ local: true, reasoningControl: true, completionId: "c-1", progress: { processed: 10, total: 40 } });
    await useChat.getState().answerNow();
    expect(endReasoning).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), undefined, "c-1", "m1");
    expect(useChat.getState().live?.reasoningControl).toBe(false);
    release();
    await sending;
    expect(useChat.getState().live).toBeUndefined();
  });
});
