import { vi } from "vitest";
import type { Conversation } from "../engine/types";

vi.mock("../engine/ipc", () => ({
  db: {
    listConversations: vi.fn(),
    createConversation: vi.fn(),
    updateConversation: vi.fn(),
    deleteConversation: vi.fn(),
    searchConversations: vi.fn(),
  },
}));

import { db } from "../engine/ipc";
import { useConversations } from "./conversations";

const conv = (id: string, updatedAt: number, extra: Partial<Conversation> = {}): Conversation => ({
  id,
  title: id,
  createdAt: updatedAt,
  updatedAt,
  providerId: "p",
  modelId: "m",
  pinned: false,
  archived: false,
  ...extra,
});

beforeEach(() => {
  vi.mocked(db.listConversations).mockReset().mockResolvedValue([]);
  vi.mocked(db.createConversation).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.updateConversation).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.deleteConversation).mockReset().mockResolvedValue(undefined);
  vi.mocked(db.searchConversations).mockReset().mockResolvedValue([]);
  useConversations.setState({ items: [], loaded: false });
});

test("create inserts a 'New chat' at the top and persists it", async () => {
  useConversations.setState({ items: [conv("old", 1)] });
  const c = await useConversations.getState().create("p1", "m1");
  expect(c).toMatchObject({ title: "New chat", providerId: "p1", modelId: "m1", pinned: false, archived: false });
  expect(db.createConversation).toHaveBeenCalledWith(c);
  expect(useConversations.getState().items.map((i) => i.id)).toEqual([c.id, "old"]);
});

test("rename, pin, archive update the item and persist; remove deletes", async () => {
  useConversations.setState({ items: [conv("a", 1)] });
  const s = useConversations.getState();
  await s.rename("a", "  Better title  ");
  expect(useConversations.getState().items[0].title).toBe("Better title");
  await s.pin("a", true);
  expect(useConversations.getState().items[0].pinned).toBe(true);
  await s.archive("a", true);
  expect(useConversations.getState().items[0].archived).toBe(true);
  expect(db.updateConversation).toHaveBeenCalledTimes(3);
  await s.remove("a");
  expect(db.deleteConversation).toHaveBeenCalledWith("a");
  expect(useConversations.getState().items).toEqual([]);
});

test("touch bumps updatedAt and re-sorts pinned first then recent", async () => {
  useConversations.setState({ items: [conv("p", 50, { pinned: true }), conv("a", 30), conv("b", 20)] });
  await useConversations.getState().touch("b", 100);
  expect(useConversations.getState().items.map((i) => i.id)).toEqual(["p", "b", "a"]);
});

test("setModel updates provider and model of a conversation", async () => {
  useConversations.setState({ items: [conv("a", 1)] });
  await useConversations.getState().setModel("a", "p9", "m9");
  expect(useConversations.getState().items[0]).toMatchObject({ providerId: "p9", modelId: "m9" });
  expect(db.updateConversation).toHaveBeenCalledWith(expect.objectContaining({ providerId: "p9", modelId: "m9" }));
});

test("search delegates to the db and empty queries short-circuit", async () => {
  vi.mocked(db.searchConversations).mockResolvedValue([{ conversationId: "a", title: "A", snippet: "x" }]);
  expect(await useConversations.getState().search("  ")).toEqual([]);
  expect(db.searchConversations).not.toHaveBeenCalled();
  expect(await useConversations.getState().search("x")).toHaveLength(1);
});

test("create applies draft chat settings; setParams persists cleaned overrides and clears them", async () => {
  const c = await useConversations.getState().create("p1", "m1", { systemPrompt: "  be terse ", params: { temperature: 0.3, stop: [] } });
  expect(c.systemPrompt).toBe("be terse");
  expect(c.params).toEqual({ temperature: 0.3 });
  expect(db.createConversation).toHaveBeenCalledWith(expect.objectContaining({ params: { temperature: 0.3 } }));

  await useConversations.getState().setParams(c.id, { think: "high", seed: undefined });
  expect(useConversations.getState().find(c.id)?.params).toEqual({ think: "high" });
  expect(db.updateConversation).toHaveBeenLastCalledWith(expect.objectContaining({ id: c.id, params: { think: "high" } }));

  await useConversations.getState().setParams(c.id, {});
  expect(useConversations.getState().find(c.id)?.params).toBeUndefined();
});

test("setContextSummary keeps the other per-chat settings", async () => {
  const c = await useConversations.getState().create("p1", "m1", { params: { temperature: 0.3, overflow: "summarize" } });
  const summary = { text: "recap", throughId: "m9", createdAt: 5 };
  await useConversations.getState().setContextSummary(c.id, summary);
  expect(useConversations.getState().find(c.id)?.params).toEqual({ temperature: 0.3, overflow: "summarize", contextSummary: summary });
  expect(db.updateConversation).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ contextSummary: summary }) }));
  await useConversations.getState().setContextSummary(c.id, undefined);
  expect(useConversations.getState().find(c.id)?.params).toEqual({ temperature: 0.3, overflow: "summarize" });
});
