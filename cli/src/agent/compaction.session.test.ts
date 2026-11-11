import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setHost } from "@tauri-apps/api/core";
import type { RunnerDeps } from "../../../src/engine/runner";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { ChatRequest, Message, ProviderAdapter, ProviderConfig } from "../../../src/engine/types";
import { HostClient } from "../host/client";
import { createFakeHost } from "../host/fakeHost";
import type { LoadedConfig } from "../config/load";
import type { PermissionGate } from "../permissions/types";
import { AgentSession, sessionDir, type AgentSessionOptions, type SessionUi } from "./session";
import { windowsPowerShellPath } from "../tools/shell";

const PS = windowsPowerShellPath();

let tmp: string;
let folder: string;
let dataDir: string;
let client: HostClient;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-compact-")));
  folder = path.join(tmp, "Proj");
  dataDir = path.join(tmp, "data");
  await fs.mkdir(folder);
  client = new HostClient(createFakeHost((req, h) => h.fail(req.id, "unknown", req.cmd)).proc);
  setHost(client);
});

afterEach(async () => {
  setHost(undefined);
  await client.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

const gate: PermissionGate = {
  askEdit: async () => ({ kind: "allow" }),
  askShell: async () => ({ kind: "allow" }),
  askOutside: async () => ({ kind: "allow" }),
  askMcp: async () => ({ kind: "allow" }),
};

function config(): LoadedConfig {
  const cfg: ProviderConfig = {
    id: "p",
    kind: "openai",
    name: "Prov",
    baseUrl: "https://api.example.com",
    hasApiKey: true,
    enabled: true,
    models: [{ id: "m", label: "Model M" }],
  };
  return { settings: normalizeSettings({ tools: { calculator: { enabled: false } } }), providers: [{ cfg, apiKey: "sk-test" }] };
}

function recordingUi() {
  const notices: string[] = [];
  const ui: SessionUi = { onAssistant: () => {}, onToolMessage: () => {}, onNotice: (t) => notices.push(t) };
  return { ui, notices };
}

const big = "x".repeat(100_000);

/** A runTurn stand-in with a different reply id each turn. */
function numberedRunTurn() {
  const seen: RunnerDeps[] = [];
  let n = 0;
  const run = async (deps: RunnerDeps): Promise<Message> => {
    seen.push(deps);
    const m: Message = {
      id: `a${++n}`,
      conversationId: deps.conv.id,
      role: "assistant",
      createdAt: 2,
      parentId: deps.messages[deps.messages.length - 1].id,
      parts: [{ type: "text", text: "done" }],
    };
    deps.onAssistant(m);
    await deps.persist(m);
    return m;
  };
  return { run, seen };
}

function summaryAdapter(text = "THE SUMMARY") {
  const requests: ChatRequest[] = [];
  const adapter: ProviderAdapter = {
    kind: "openai",
    listModels: async () => [],
    async *chat(_c, _k, req) {
      requests.push(req);
      yield { type: "text", delta: text };
      yield { type: "done", finishReason: "stop" };
    },
  };
  return { adapter, requests };
}

function mk(extra: Partial<AgentSessionOptions> & { compaction?: Record<string, unknown>; limit?: number; small?: boolean } = {}) {
  const { compaction, limit, small, ...rest } = extra;
  const cf = config();
  if (limit) cf.providers[0].cfg.models[0].contextLength = limit;
  if (small) cf.providers[0].cfg.models.push({ id: "small", label: "Small" });
  return new AgentSession({
    folder,
    config: cf,
    host: client,
    gate,
    shell: { exe: PS, name: "PowerShell 7" },
    model: { providerId: "p", modelId: "m" },
    ...(small ? { smallModel: { providerId: "p", modelId: "small" } } : {}),
    dataDir,
    // keeps the title request out of the adapter's recorded requests
    titleFn: async () => "A title",
    settings: { compaction: { keep_tokens: 50, ...compaction } } as AgentSessionOptions["settings"],
    ...rest,
  });
}

const saved = async (s: AgentSession) => JSON.parse(await fs.readFile(path.join(sessionDir(dataDir, folder), `${s.id}.json`), "utf8"));

describe("AgentSession compaction", () => {
  it("/compact summarises older turns and later requests send only the kept ones plus the summary", async () => {
    const { run, seen } = numberedRunTurn();
    const { adapter, requests } = summaryAdapter("THE SUMMARY with sk-test in it");
    const s = mk({ runTurn: run, adapterFor: () => adapter });
    for (const t of ["one", "two", "three"]) await s.send(`${t} ${"y".repeat(300)}`, recordingUi().ui);
    const notice = await s.compact("manual");
    expect(notice).toBe("Compacted 4 earlier messages into a summary.");
    expect(requests).toHaveLength(1);
    await s.send("four", recordingUi().ui);
    const d = seen[seen.length - 1];
    expect(d.messages.map((m) => m.id)).toEqual([s.messages[4].id, "a3", s.messages[6].id]);
    expect(d.systemPrompt).toContain("THE SUMMARY");
    expect(d.systemPrompt).not.toContain("sk-test");
    // the conversation itself is untouched
    expect(s.messages).toHaveLength(8);
    await s.dispose();
    const file = await saved(s);
    expect(file.compacted.text).not.toContain("sk-test");
    expect(file.compacted.throughId).toBe("a2");
  });

  it("uses small_model for the summary when set", async () => {
    const { run } = numberedRunTurn();
    const { adapter, requests } = summaryAdapter();
    const s = mk({ runTurn: run, adapterFor: () => adapter, small: true });
    for (const t of ["one", "two"]) await s.send(`${t} ${"y".repeat(300)}`, recordingUi().ui);
    await s.compact("manual");
    expect(requests[0].model).toBe("small");
    await s.dispose();
  });

  it("nothing older than keep_tokens -> 'Nothing to compact yet.'", async () => {
    const { run } = numberedRunTurn();
    const { adapter, requests } = summaryAdapter();
    const s = mk({ runTurn: run, adapterFor: () => adapter, compaction: { keep_tokens: 15000 } });
    await s.send("hello", recordingUi().ui);
    await s.send("again", recordingUi().ui);
    expect(await s.compact("manual")).toBe("Nothing to compact yet.");
    expect(requests).toHaveLength(0);
    await s.dispose();
  });

  it("auto compaction runs before a turn once the estimate passes limit - buffer", async () => {
    const { run, seen } = numberedRunTurn();
    const { adapter, requests } = summaryAdapter();
    const s = mk({ runTurn: run, adapterFor: () => adapter, limit: 60_000, compaction: { buffer: 0 } });
    const ui = recordingUi();
    await s.send(big, ui.ui); // fits
    await s.send(big, ui.ui); // over, but one turn only: nothing older to summarise
    expect(requests).toHaveLength(0);
    expect(ui.notices).toEqual([]);
    await s.send(big, ui.ui);
    expect(requests).toHaveLength(1);
    expect(ui.notices).toContain("Compacted 2 earlier messages into a summary.");
    // the third turn went out without the first
    expect(seen[2].messages.map((m) => m.id)).toEqual([s.messages[2].id, "a2", s.messages[4].id]);
    expect(seen[2].systemPrompt).toContain("THE SUMMARY");
    await s.dispose();
  });

  it("a failed auto compaction notices and the turn still runs", async () => {
    const { run, seen } = numberedRunTurn();
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      // eslint-disable-next-line require-yield
      async *chat() {
        throw new Error("model down");
      },
    };
    const s = mk({ runTurn: run, adapterFor: () => adapter, limit: 60_000, compaction: { buffer: 0 } });
    const ui = recordingUi();
    for (let i = 0; i < 3; i++) await s.send(big, ui.ui);
    expect(seen).toHaveLength(3);
    expect(ui.notices.some((n) => n.includes("model down"))).toBe(true);
    await s.dispose();
  });

  it("a failed auto compaction never puts the API key in the notice", async () => {
    const { run } = numberedRunTurn();
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      // eslint-disable-next-line require-yield
      async *chat() {
        throw new Error("401 bad key sk-test");
      },
    };
    const s = mk({ runTurn: run, adapterFor: () => adapter, limit: 60_000, compaction: { buffer: 0 } });
    const ui = recordingUi();
    for (let i = 0; i < 3; i++) await s.send(big, ui.ui);
    expect(ui.notices.some((n) => n.includes("Couldn't summarise"))).toBe(true);
    expect(ui.notices.join("\n")).not.toContain("sk-test");
    await s.dispose();
  });

  it("compaction.auto false sets the overflow policy to truncate and never auto-compacts", async () => {
    const { run, seen } = numberedRunTurn();
    const { adapter, requests } = summaryAdapter();
    const s = mk({ runTurn: run, adapterFor: () => adapter, limit: 60_000, compaction: { auto: false, buffer: 0 } });
    for (let i = 0; i < 3; i++) await s.send(big, recordingUi().ui);
    expect(requests).toHaveLength(0);
    expect(seen.every((d) => d.conv.params?.overflow === "truncate")).toBe(true);
    await s.dispose();
  });

  it("a resumed session reuses its compacted summary", async () => {
    const first = mk({ runTurn: numberedRunTurn().run });
    await first.send("first question", recordingUi().ui);
    await first.dispose();
    const stored = await saved(first);
    stored.compacted = { text: "RESUMED SUMMARY", throughId: "a1", createdAt: 1 };
    const again = numberedRunTurn();
    const resumed = mk({ runTurn: again.run, resume: stored });
    await resumed.send("second question", recordingUi().ui);
    await resumed.dispose();
    expect(again.seen[0].messages).toHaveLength(1);
    expect(again.seen[0].systemPrompt).toContain("RESUMED SUMMARY");
  });

  it("Esc (stop) during /compact ends it and changes nothing", async () => {
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      async *chat(_c, _k, _r, signal) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { run, seen } = numberedRunTurn();
    const s = mk({ runTurn: run, adapterFor: () => adapter });
    for (const t of ["one", "two"]) await s.send(`${t} ${"y".repeat(300)}`, recordingUi().ui);
    const p = s.compact("manual");
    await new Promise((r) => setTimeout(r, 50));
    s.stop();
    expect(await p).toBe("Compaction stopped.");
    await s.send("three", recordingUi().ui);
    expect(seen[seen.length - 1].messages).toHaveLength(5);
    await s.dispose();
  });
});
