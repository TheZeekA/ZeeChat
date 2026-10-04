import { activeCompareGroup, comparedParams, compareTargets, localHost, runLanes, scheduleLanes } from "./compare";
import { buildTree } from "./tree";
import type { Message, ProviderConfig } from "./types";

const prov = (id: string, kind: ProviderConfig["kind"], baseUrl: string, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id,
  kind,
  name: id,
  baseUrl,
  hasApiKey: false,
  enabled: true,
  models: [{ id: "a" }, { id: "b" }],
  ...extra,
});

const ollama = prov("ollama", "ollama", "http://localhost:11434");
const llama = prov("llama", "openai", "http://127.0.0.1:8080/v1", { flavor: "llamacpp" });
const lan = prov("lan", "ollama", "http://192.168.1.20:11434");
const openai = prov("openai", "openai", "https://api.openai.com/v1", { flavor: "generic" });
const anthropic = prov("anthropic", "anthropic", "https://api.anthropic.com");

describe("localHost", () => {
  it("folds loopback names together and ignores the port", () => {
    expect(localHost(ollama)).toBe("localhost");
    expect(localHost(llama)).toBe("localhost");
    expect(localHost(prov("x", "openai", "http://[::1]:1234/v1", { flavor: "lmstudio" }))).toBe("localhost");
    expect(localHost(lan)).toBe("192.168.1.20");
  });
  it("is undefined for hosted providers", () => {
    expect(localHost(openai)).toBeUndefined();
    expect(localHost(anthropic)).toBeUndefined();
  });
});

describe("scheduleLanes", () => {
  const ids = (lanes: ProviderConfig[][]) => lanes.map((l) => l.map((p) => p.id));
  it("runs local providers on the same host one after another", () => {
    expect(ids(scheduleLanes([ollama, llama], (p) => p))).toEqual([["ollama", "llama"]]);
  });
  it("runs hosted providers and different hosts in parallel", () => {
    expect(ids(scheduleLanes([ollama, openai, anthropic], (p) => p))).toEqual([["ollama"], ["openai"], ["anthropic"]]);
    expect(ids(scheduleLanes([ollama, lan], (p) => p))).toEqual([["ollama"], ["lan"]]);
  });
  it("keeps the input order within and across lanes", () => {
    expect(ids(scheduleLanes([openai, ollama, lan, llama], (p) => p))).toEqual([["openai"], ["ollama", "llama"], ["lan"]]);
  });
});

describe("runLanes", () => {
  it("runs lanes concurrently and each lane in order", async () => {
    const log: string[] = [];
    const gates: Record<string, () => void> = {};
    const run = (id: string) =>
      new Promise<void>((resolve) => {
        log.push(`start ${id}`);
        gates[id] = () => {
          log.push(`end ${id}`);
          resolve();
        };
      });
    const done = runLanes([["a1", "a2"], ["b"]], run);
    await Promise.resolve();
    expect(log).toEqual(["start a1", "start b"]);
    gates.b();
    gates.a1();
    await vi.waitFor(() => expect(log).toContain("start a2"));
    gates.a2();
    await done;
    expect(log).toEqual(["start a1", "start b", "end b", "end a1", "start a2", "end a2"]);
  });

  it("skips queued runs once aborted", async () => {
    const ctl = new AbortController();
    const started: string[] = [];
    await runLanes(
      [["a1", "a2"]],
      async (id) => {
        started.push(id);
        ctl.abort();
      },
      ctl.signal,
    );
    expect(started).toEqual(["a1"]);
  });
});

describe("compareTargets", () => {
  it("drops the chat's own model, duplicates, missing/disabled models, and caps at two", () => {
    const disabled = { ...openai, id: "off", enabled: false };
    const out = compareTargets(
      [
        { providerId: "ollama", modelId: "a" }, // the chat's own
        { providerId: "ollama", modelId: "b" },
        { providerId: "ollama", modelId: "b" }, // duplicate
        { providerId: "off", modelId: "a" },
        { providerId: "openai", modelId: "nope" },
        { providerId: "openai", modelId: "a" },
        { providerId: "anthropic", modelId: "a" }, // over the cap
      ],
      { providerId: "ollama", modelId: "a" },
      [ollama, openai, anthropic, disabled],
    );
    expect(out.map((t) => `${t.cfg.id}/${t.modelId}`)).toEqual(["ollama/b", "openai/a"]);
    expect(compareTargets(undefined, { providerId: "x", modelId: "y" }, [ollama])).toEqual([]);
  });
});

test("comparedParams keeps sampling settings but not the per-model window or keep-alive", () => {
  expect(comparedParams({ temperature: 0.2, numCtx: 32768, keepAlive: "-1", compare: [{ providerId: "p", modelId: "m" }], tools: { webSearch: false } })).toEqual({
    temperature: 0.2,
    tools: { webSearch: false },
  });
  expect(comparedParams(undefined)).toBeUndefined();
});

describe("activeCompareGroup", () => {
  const msg = (id: string, role: Message["role"], parentId: string | undefined, createdAt: number, meta?: Message["meta"]): Message => ({
    id,
    conversationId: "c",
    role,
    parts: [{ type: "text", text: id }],
    createdAt,
    ...(parentId ? { parentId } : {}),
    ...(meta ? { meta } : {}),
  });
  const g = (group: string, extra: Message["meta"] = {}) => ({ compareGroup: group, ...extra });
  const nodes = [
    msg("u1", "user", undefined, 1),
    msg("a1", "assistant", "u1", 2, g("g1")),
    msg("b1", "assistant", "u1", 3, g("g1")),
    msg("u2", "user", "a1", 4),
    msg("a2", "assistant", "u2", 5, g("g2")),
    msg("b2", "assistant", "u2", 6, g("g2")),
    msg("c2", "assistant", "u2", 7, g("g2")),
    msg("r2", "assistant", "u2", 8),
  ];
  const tree = buildTree(nodes);
  const path = (...ids: string[]) => ids.map((id) => tree.byId.get(id)!);

  it("shows the latest user message's group side by side", () => {
    const v = activeCompareGroup(tree, path("u1", "a1", "u2", "a2"));
    expect(v).toMatchObject({ anchorIndex: 2, groupId: "g2" });
    expect(v!.replies.map((m) => m.id)).toEqual(["a2", "b2", "c2"]);
  });

  it("older groups and plain replies show as normal branches", () => {
    expect(activeCompareGroup(tree, path("u1", "a1"))).toMatchObject({ groupId: "g1" });
    expect(activeCompareGroup(tree, path("u1", "a1", "u2"))).toBeUndefined();
    expect(activeCompareGroup(tree, path("u1", "a1", "u2", "r2"))).toBeUndefined();
  });

  it("a kept group shows as normal branches", () => {
    const kept = buildTree(nodes.map((m) => (m.id === "b2" ? { ...m, meta: g("g2", { compareKept: true }) } : m)));
    expect(activeCompareGroup(kept, ["u1", "a1", "u2", "b2"].map((id) => kept.byId.get(id)!))).toBeUndefined();
  });

  it("a send in progress shows before its replies exist", () => {
    const v = activeCompareGroup(tree, path("u1", "a1", "u2"), { groupId: "g3", anchorId: "u2" });
    expect(v).toMatchObject({ anchorIndex: 2, groupId: "g3", replies: [] });
    expect(activeCompareGroup(tree, path("u1", "a1", "u2"), { groupId: "g3", anchorId: "u1" })).toBeUndefined();
  });
});
