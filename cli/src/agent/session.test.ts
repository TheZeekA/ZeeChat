import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setHost } from "@tauri-apps/api/core";
import type { RunnerDeps } from "../../../src/engine/runner";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { ChatRequest, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "../../../src/engine/types";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost } from "../host/fakeHost";
import { Gate } from "../permissions/gate";
import { PermissionStore } from "../permissions/store";
import type { Decision, PermissionGate, PromptAnswer } from "../permissions/types";
import type { LoadedConfig } from "../config/load";
import { startMcp, stopMcp } from "./mcp";
import { fallbackTitle } from "../../../src/engine/title";
import { AgentSession, sessionDir, type AgentSessionOptions, type SessionUi } from "./session";
import { windowsPowerShellPath } from "../tools/shell";
import { endReasoning } from "../../../src/engine/providers/openai";

// Only the llama-server "Answer now" call is replaced.
vi.mock("../../../src/engine/providers/openai", async (orig) => ({ ...(await orig<typeof import("../../../src/engine/providers/openai")>()), endReasoning: vi.fn() }));

/** The shell by absolute path (a bare name is refused: R19). */
const PS = windowsPowerShellPath();

let tmp: string;
let folder: string;
let dataDir: string;
let fake: FakeHost;
let client: HostClient;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-session-")));
  folder = path.join(tmp, "Proj");
  dataDir = path.join(tmp, "data");
  await fs.mkdir(folder);
  fake = createFakeHost((req, h) => {
    if (req.cmd === "mcp_start") return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
    if (req.cmd === "mcp_call_tool") return h.reply(req.id, { content: "found it", isError: false });
    if (req.cmd === "mcp_stop") return h.reply(req.id, null);
    if (req.cmd === "get_secret") return h.reply(req.id, JSON.stringify({ TOKEN: "env-secret" }));
    h.fail(req.id, "unknown", req.cmd);
  });
  client = new HostClient(fake.proc);
  setHost(client);
});

afterEach(async () => {
  await stopMcp(config());
  setHost(undefined);
  await client.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

const cfg = (tools?: boolean): ProviderConfig => ({
  id: "p",
  kind: "openai",
  name: "Prov",
  baseUrl: "https://api.example.com",
  hasApiKey: true,
  enabled: true,
  models: [{ id: "m", label: "Model M", ...(tools === undefined ? {} : { tools }) }],
});

function config(tools?: boolean, settings: Record<string, unknown> = {}): LoadedConfig {
  return {
    settings: normalizeSettings({
      tools: { calculator: { enabled: false } },
      mcpServers: [{ id: "srv", name: "Server", command: "C:\\fake\\srv.exe", args: [], env: {}, envKeys: ["TOKEN"], enabled: true }],
      ...settings,
    }),
    providers: [{ cfg: cfg(tools), apiKey: "sk-test" }],
  };
}

function fakeGate(answer: Decision = { kind: "allow" }) {
  const calls: Array<{ tool: string; args: unknown }> = [];
  const gate: PermissionGate = {
    askEdit: async () => answer,
    askShell: async () => answer,
    askOutside: async () => answer,
    askMcp: async (tool, args) => {
      calls.push({ tool, args });
      return answer;
    },
  };
  return { gate, calls };
}

function recordingUi() {
  const notices: string[] = [];
  const assistants: Message[] = [];
  const ui: SessionUi = { onAssistant: (m) => assistants.push(m), onToolMessage: () => {}, onNotice: (t) => notices.push(t) };
  return { ui, notices, assistants };
}

/** A runTurn stand-in: records the deps and answers "done". */
function fakeRunTurn() {
  const seen: RunnerDeps[] = [];
  const run = async (deps: RunnerDeps): Promise<Message> => {
    seen.push(deps);
    const m: Message = {
      id: "a1",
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

function session(
  opts: { tools?: boolean; gate?: PermissionGate; runTurn?: (d: RunnerDeps) => Promise<Message>; config?: LoadedConfig; disposeTimeoutMs?: number } = {},
) {
  return new AgentSession({
    folder,
    config: opts.config ?? config(opts.tools),
    host: client,
    gate: opts.gate ?? fakeGate().gate,
    shell: { exe: PS, name: "PowerShell 7" },
    model: { providerId: "p", modelId: "m" },
    dataDir,
    runTurn: opts.runTurn ?? fakeRunTurn().run,
    disposeTimeoutMs: opts.disposeTimeoutMs,
  });
}

describe("AgentSession", () => {
  it("send runs a turn with agent options", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ runTurn: run });
    await s.send("fix the bug", recordingUi().ui);
    expect(seen).toHaveLength(1);
    const d = seen[0];
    expect(d.maxToolRounds).toBe(200);
    expect(d.maxToolRepairs).toBe(5);
    expect(d.maxStalledRounds).toBe(0);
    expect(d.serialToolCalls).toBe(true);
    expect(d.pruneToolResults).toBe(true);
    expect(d.systemPrompt).toContain(folder);
    expect(d.systemPrompt).toContain("PowerShell 7");
    expect(d.apiKey).toBe("sk-test");
    expect(d.conv.params?.overflow).toBe("summarize");
    expect(typeof d.summarize).toBe("function");
    expect(d.retrieve).toBeUndefined();
    const names = d.tools.map((t) => t.definition.name);
    expect(names).toEqual(expect.arrayContaining(["read", "list", "glob", "grep", "edit", "write", "shell", "web_search", "fetch_url", "get_current_datetime"]));
    expect(names).not.toContain("calculator");
    // the desktop Workspace file tools need the app; the terminal has its own
    for (const n of ["create_file", "edit_file", "read_file", "list_files"]) expect(names).not.toContain(n);
    expect(d.messages.map((m) => m.role)).toEqual(["user"]);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    // the system prompt is byte-stable across turns
    await s.send("and again", recordingUi().ui);
    expect(seen[1].systemPrompt).toBe(d.systemPrompt);
    expect(seen[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(seen[1].messages[2].parentId).toBe("a1");
    await s.dispose();
  });

  it("shell and tool_output settings reach the tools", async () => {
    const { run, seen } = fakeRunTurn();
    const s = new AgentSession({
      folder,
      config: config(),
      host: client,
      gate: fakeGate().gate,
      shell: { exe: "C:\\Windows\\System32\\cmd.exe", name: "cmd.exe", family: "cmd" },
      settings: { shell: { timeout: 45_000, env: { CI: "1" } }, tool_output: { max_lines: 99_999, max_bytes: 4096 } },
      model: { providerId: "p", modelId: "m" },
      dataDir,
      runTurn: run,
    });
    expect(s.caps).toEqual({ maxLines: 20_000, maxBytes: 4096, shellChars: 4096 });
    await s.send("hi", recordingUi().ui);
    const byName = (n: string) => seen[0].tools.find((t) => t.definition.name === n)!;
    expect(byName("shell").definition.description).toMatch(/cmd\.exe/);
    expect(byName("shell").definition.description).toContain("Default timeout 45000 ms");
    expect(byName("read").definition.description).toContain("up to 20000 lines");
    await s.dispose();
  });

  it("records a snapshot of a file a tool writes, unless snapshots is false", async () => {
    for (const on of [true, false]) {
      const { run, seen } = fakeRunTurn();
      const s = new AgentSession({
        folder,
        config: config(),
        host: client,
        gate: fakeGate().gate,
        shell: { exe: PS, name: "PowerShell" },
        ...(on ? {} : { settings: { snapshots: false } }),
        model: { providerId: "p", modelId: "m" },
        dataDir,
        runTurn: run,
      });
      expect(!!s.snapshots).toBe(on);
      await s.send("hi", recordingUi().ui);
      if (s.snapshots) {
        const f = path.join(folder, "f.txt");
        await fs.writeFile(f, "old");
        await seen[0].tools.find((t) => t.definition.name === "write")!.run({ path: "f.txt", content: "new" }, {} as never);
        const turn = s.snapshots.turns()[0];
        expect(turn.turnId).toBe(s.messages[0].id);
        expect(turn.files[0].original).not.toBe("absent");
      }
      await s.dispose();
    }
  });

  it("session file written atomically and readable", async () => {
    const s = session();
    await s.send("hello", recordingUi().ui);
    await s.dispose();
    const hash = createHash("sha1").update(path.resolve(folder).toLowerCase()).digest("hex").slice(0, 12);
    const dir = path.join(dataDir, "cli", "sessions", hash);
    expect(await fs.readdir(dir)).toEqual([`${s.id}.json`]);
    const saved = JSON.parse(await fs.readFile(path.join(dir, `${s.id}.json`), "utf8"));
    expect(saved).toMatchObject({ id: s.id, folder, providerId: "p", modelId: "m" });
    expect(typeof saved.createdAt).toBe("number");
    expect(typeof saved.updatedAt).toBe("number");
    expect(saved.messages.map((m: Message) => m.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(saved)).not.toContain("sk-test");
  });

  it("mcp tool asks before running", async () => {
    const started = await startMcp(config(), undefined, process.env, { changedBy: {} });
    expect(started.errors).toEqual([]);
    expect(started.tools.map((t) => t.definition.name)).toEqual(["mcp__srv__lookup"]);
    expect(fake.requests.find((r) => r.cmd === "mcp_start")?.args).toMatchObject({ config: { id: "srv", env: { TOKEN: "env-secret" } } });

    const { run, seen } = fakeRunTurn();
    const denied = fakeGate({ kind: "deny", reason: "not now" });
    const s = session({ runTurn: run, gate: denied.gate });
    await s.send("look it up", recordingUi().ui);
    const tool = seen[0].tools.find((t) => t.definition.name === "mcp__srv__lookup")!;
    expect(tool).toBeDefined();
    const out = await tool.run({ q: 1 }, { settings: config().settings });
    expect(out).toContain("declined");
    expect(denied.calls).toEqual([{ tool: "mcp__srv__lookup", args: { q: 1 } }]);
    expect(fake.requests.some((r) => r.cmd === "mcp_call_tool")).toBe(false);

    const allowed = fakeGate();
    const s2 = session({ runTurn: run, gate: allowed.gate });
    await s2.send("again", recordingUi().ui);
    const tool2 = seen[1].tools.find((t) => t.definition.name === "mcp__srv__lookup")!;
    await expect(tool2.run({}, { settings: config().settings })).resolves.toBe("found it");
    expect(allowed.calls).toHaveLength(1);
    await s.dispose();
    await s2.dispose();
  });

  it("fetch_url and web_search ask the gate with the URL / query before running", async () => {
    const asked: Array<[string, string]> = [];
    const gate: PermissionGate = {
      ...fakeGate().gate,
      askTool: async (tool, subject) => {
        asked.push([tool, subject]);
        return { kind: "deny", text: `This action is not allowed by the user's settings (rule "${tool}" in s.json).` };
      },
    };
    const { run, seen } = fakeRunTurn();
    const s = session({ runTurn: run, gate });
    await s.send("look", recordingUi().ui);
    const byName = (n: string) => seen[0].tools.find((t) => t.definition.name === n)!;
    expect(await byName("fetch_url").run({ url: " https://example.com " }, { settings: config().settings })).toBe(
      `This action is not allowed by the user's settings (rule "fetch_url" in s.json).`,
    );
    expect(await byName("web_search").run({ query: "zeechat" }, { settings: config().settings })).toContain('rule "web_search"');
    expect(asked).toEqual([
      ["fetch_url", "https://example.com"],
      ["web_search", "zeechat"],
    ]);
    expect(fake.requests.filter((r) => /fetch|search/i.test(r.cmd))).toEqual([]);
    await s.dispose();
  });

  it("a server that fails to start is reported, not fatal", async () => {
    fake = createFakeHost((req, h) => {
      if (req.cmd === "mcp_start") return h.fail(req.id, "io", "spawn failed");
      h.reply(req.id, null);
    });
    await client.stop();
    client = new HostClient(fake.proc);
    setHost(client);
    const started = await startMcp(config(), undefined, process.env, { changedBy: {} });
    expect(started.tools).toEqual([]);
    expect(started.errors).toEqual(["Server: spawn failed"]);
  });

  it("tools:false model emits notice", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ tools: false, runTurn: run });
    const { ui, notices } = recordingUi();
    await s.send("hi", ui);
    expect(notices).toContain("Model M can't use tools, so it can chat but not read or change files. Pick another model with /model.");
    expect(seen).toHaveLength(1);
    await s.dispose();
  });

  it("runs with the engine's runTurn and a scripted adapter", async () => {
    const scripts: StreamEvent[][] = [
      [
        { type: "tool_call", index: 0, id: "c1", name: "get_current_datetime", argsDelta: "{}" },
        { type: "done", finishReason: "tool_calls" },
      ],
      [{ type: "text", delta: "It is now." }, { type: "done", finishReason: "stop" }],
    ];
    const requests: ChatRequest[] = [];
    let n = 0;
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      async *chat(_c, _k, req) {
        requests.push(req);
        for (const e of scripts[n++]) yield e;
      },
    };
    const s = new AgentSession({
      folder,
      config: config(),
      host: client,
      gate: fakeGate().gate,
      shell: { exe: PS, name: "PowerShell 7" },
      model: { providerId: "p", modelId: "m" },
      dataDir,
      adapterFor: () => adapter,
    });
    await s.send("what time is it?", recordingUi().ui);
    await s.dispose();
    expect(requests[0].system).toContain(folder);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    const saved = JSON.parse(await fs.readFile(path.join(sessionDir(dataDir, folder), `${s.id}.json`), "utf8"));
    expect(saved.messages).toEqual(JSON.parse(JSON.stringify(s.messages)));
  });

  it("provider errors echoing the key or a header value are masked on screen and in the session file", async () => {
    const seen: Array<{ key?: string; headers?: Record<string, string> }> = [];
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      async *chat(c, k) {
        seen.push({ key: k, headers: c.headers });
        yield { type: "error", message: "401: bad key sk-secret-key-1 (X-Auth: hdr-value-1234, piece env-piece-777)" };
      },
    };
    const base = config();
    const withSecrets: LoadedConfig = {
      ...base,
      providers: [{ cfg: { ...cfg(), headers: { "X-Auth": "hdr-value-1234" } }, apiKey: "sk-secret-key-1" }],
    };
    const s = new AgentSession({
      folder,
      config: withSecrets,
      host: client,
      gate: fakeGate().gate,
      shell: { exe: PS, name: "PowerShell 7" },
      model: { providerId: "p", modelId: "m" },
      dataDir,
      adapterFor: () => adapter,
      secrets: new Set(["env-piece-777"]),
    });
    const rec = recordingUi();
    await s.send("hi", rec.ui);
    await s.dispose();
    // the provider still got the real values
    expect(seen[0]).toEqual({ key: "sk-secret-key-1", headers: { "X-Auth": "hdr-value-1234" } });
    const shown = JSON.stringify([rec.assistants, rec.notices]);
    const saved = await fs.readFile(path.join(sessionDir(dataDir, folder), `${s.id}.json`), "utf8");
    for (const text of [shown, saved, JSON.stringify(s.messages)]) {
      expect(text).toContain("••••");
      for (const secret of ["sk-secret-key-1", "hdr-value-1234", "env-piece-777"]) expect(text).not.toContain(secret);
    }
  });

  describe("stop while a permission prompt is open", () => {
    const cases: Array<{ kind: string; call: { name: string; args: Record<string, unknown> }; mcp?: boolean }> = [
      { kind: "edit", call: { name: "write", args: { path: "new.txt", content: "x" } } },
      { kind: "shell", call: { name: "shell", args: { command: "New-Item marker.txt" } } },
      { kind: "mcp", call: { name: "mcp__srv__lookup", args: { q: 1 } }, mcp: true },
    ];
    for (const c of cases) {
      it(`${c.kind}: the turn ends aborted, the tool does not run, the prompt closes`, async () => {
        if (c.mcp) await startMcp(config(), undefined, process.env, { changedBy: {} });
        const prompts: Array<{ kind: string; signal?: AbortSignal }> = [];
        const store = new PermissionStore(path.join(dataDir, "cli", "permissions.json"));
        await store.load();
        const gate = new Gate(folder, store, (req, signal) => {
          prompts.push({ kind: req.kind, signal });
          return new Promise<PromptAnswer>(() => {}); // never answered
        });
        const adapter: ProviderAdapter = {
          kind: "openai",
          listModels: async () => [],
          async *chat() {
            yield { type: "tool_call", index: 0, id: "c1", name: c.call.name, argsDelta: JSON.stringify(c.call.args) };
            yield { type: "done", finishReason: "tool_calls" };
          },
        };
        const s = new AgentSession({
          folder,
          config: config(),
          host: client,
          gate,
          shell: { exe: PS, name: "PowerShell 7" },
          model: { providerId: "p", modelId: "m" },
          dataDir,
          adapterFor: () => adapter,
        });
        const done = s.send("go", recordingUi().ui);
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        expect(prompts[0].kind).toBe(c.kind);
        const t0 = Date.now();
        s.stop();
        await done;
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(prompts[0].signal?.aborted).toBe(true);
        const last = s.messages.filter((m) => m.role === "assistant").pop();
        expect(last?.meta?.finishReason).toBe("aborted");
        expect(await fs.readdir(folder)).toEqual([]);
        expect(fake.requests.some((r) => r.cmd === "mcp_call_tool")).toBe(false);
        await s.dispose();
      });
    }
  });

  it("a new session (/new) resets the gate's session approvals", async () => {
    const resetSession = vi.fn();
    const gate: PermissionGate = { ...fakeGate().gate, resetSession };
    session({ gate });
    expect(resetSession).toHaveBeenCalledTimes(1);
    session({ gate });
    expect(resetSession).toHaveBeenCalledTimes(2);
  });

  it("a gate without cancelPending still lets a stopped turn end, and dispose is bounded", async () => {
    const hanging: PermissionGate = {
      askEdit: () => new Promise(() => {}),
      askShell: () => new Promise(() => {}),
      askOutside: () => new Promise(() => {}),
      askMcp: () => new Promise(() => {}),
    };
    const adapter: ProviderAdapter = {
      kind: "openai",
      listModels: async () => [],
      async *chat() {
        yield { type: "tool_call", index: 0, id: "c1", name: "shell", argsDelta: JSON.stringify({ command: "dir" }) };
        yield { type: "done", finishReason: "tool_calls" };
      },
    };
    const s = new AgentSession({
      folder,
      config: config(),
      host: client,
      gate: hanging,
      shell: { exe: PS, name: "PowerShell 7" },
      model: { providerId: "p", modelId: "m" },
      dataDir,
      adapterFor: () => adapter,
    });
    const done = s.send("go", recordingUi().ui);
    await new Promise((r) => setTimeout(r, 30));
    s.stop();
    await done;
    expect(s.messages.filter((m) => m.role === "assistant").pop()?.meta?.finishReason).toBe("aborted");

    // A turn that ignores the signal entirely: dispose still returns.
    const stuck = session({ runTurn: () => new Promise<Message>(() => {}), disposeTimeoutMs: 50 });
    void stuck.send("x", recordingUi().ui);
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    await stuck.dispose();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("stop cancels queued sends", async () => {
    const { run, seen } = fakeRunTurn();
    let release: (() => void) | undefined;
    const s = session({
      runTurn: async (d) => {
        if (!seen.length) await new Promise<void>((r) => (release = r));
        return run(d);
      },
    });
    const first = s.send("one", recordingUi().ui);
    const second = s.send("two", recordingUi().ui);
    await vi.waitFor(() => expect(release).toBeDefined());
    s.stop();
    release!();
    await first;
    await second;
    expect(seen).toHaveLength(1);
    expect(s.messages.filter((m) => m.role === "user")).toHaveLength(1);
    // later sends run normally
    await s.send("three", recordingUi().ui);
    expect(seen).toHaveLength(2);
    await s.dispose();
  });

  it("stop aborts the running turn", async () => {
    let signal: AbortSignal | undefined;
    const s = session({
      runTurn: (d) =>
        new Promise<Message>((resolve) => {
          signal = d.signal;
          d.signal.addEventListener("abort", () => resolve({ id: "a", conversationId: d.conv.id, role: "assistant", createdAt: 1, parts: [] }));
        }),
    });
    const p = s.send("long job", recordingUi().ui);
    await new Promise((r) => setTimeout(r, 10));
    s.stop();
    await p;
    expect(signal?.aborted).toBe(true);
    await s.dispose();
  });

  it("runShell (a command template's !cmd) asks the gate with the command and returns the denial text", async () => {
    const asked: string[] = [];
    const gate: PermissionGate = {
      ...fakeGate().gate,
      askShell: async (c) => {
        asked.push(c);
        return { kind: "deny", reason: "not now" };
      },
    };
    const s = session({ gate });
    expect(await s.runShell("git diff")).toBe("The user declined this action. Reason: not now");
    expect(asked).toEqual(["git diff"]);
    await s.dispose();
  });

  it("send with a model uses it for that turn only", async () => {
    const two: LoadedConfig = { ...config(), providers: [{ cfg: { ...cfg(), models: [{ id: "m", label: "M" }, { id: "m2", label: "M2" }] }, apiKey: "sk-test" }] };
    const { run, seen } = fakeRunTurn();
    const s = session({ runTurn: run, config: two });
    await s.send("one", recordingUi().ui, { model: { providerId: "p", modelId: "m2" } });
    await s.send("two", recordingUi().ui);
    expect(seen.map((d) => d.conv.modelId)).toEqual(["m2", "m"]);
    expect(s.currentModel).toEqual({ providerId: "p", modelId: "m" });
    await s.dispose();
  });

  it("attachments join the user message; attach resolves mentions with the turn model's vision", async () => {
    const two: LoadedConfig = {
      ...config(),
      providers: [{ cfg: { ...cfg(), models: [{ id: "m", label: "M" }, { id: "eyes", label: "Eyes", vision: true }] }, apiKey: "sk-test" }],
    };
    await fs.writeFile(path.join(folder, "a.txt"), "alpha\n");
    await fs.writeFile(path.join(folder, "p.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { run, seen } = fakeRunTurn();
    const s = session({ runTurn: run, config: two });
    const blind = await s.attach(["a.txt", "p.png"]);
    expect(blind.labels).toEqual(["a.txt (1 line)"]);
    expect(blind.notices).toEqual(["@p.png is an image, and this model can't see images; not attached"]);
    const eyes = await s.attach(["p.png"], { providerId: "p", modelId: "eyes" });
    expect(eyes.parts[0]).toMatchObject({ type: "image", mime: "image/png" });
    await s.send("look @a.txt", recordingUi().ui, { attachments: blind.parts });
    const user = seen[0].messages[seen[0].messages.length - 1];
    expect(user.parts).toEqual([{ type: "text", text: "look @a.txt" }, ...blind.parts]);
    await s.dispose();
  });

  it("stop() during attach closes the open mention prompt and asks about no further mention", async () => {
    const asked: string[] = [];
    const gate: PermissionGate = { ...fakeGate().gate, askOutside: (_t, p) => (asked.push(p), new Promise<Decision>(() => {})) };
    const s = session({ gate });
    const pending = s.attach(["../a.txt", "../b.txt"]);
    await new Promise((r) => setTimeout(r, 20));
    s.stop();
    const r = await pending;
    expect(asked).toHaveLength(1);
    expect(r.parts).toEqual([]);
    await s.dispose();
  });

  describe("resume and titles", () => {
    const sessionFile = (id: string) => path.join(sessionDir(dataDir, folder), `${id}.json`);
    type TitleFn = NonNullable<AgentSessionOptions["titleFn"]>;
    function titled(titleFn: TitleFn, extra: Partial<AgentSessionOptions> = {}) {
      return new AgentSession({
        folder,
        config: config(),
        host: client,
        gate: fakeGate().gate,
        shell: { exe: PS, name: "PowerShell 7" },
        model: { providerId: "p", modelId: "m" },
        dataDir,
        runTurn: fakeRunTurn().run,
        titleFn,
        ...extra,
      });
    }
    const withTitles = () => {
      const titles: string[] = [];
      const base = recordingUi();
      return { ...base, titles, ui: { ...base.ui, onTitle: (t: string) => titles.push(t) } as SessionUi };
    };

    it("resume keeps the id, messages and summary and appends the next turn to the same file", async () => {
      const first = session();
      await first.send("first question", recordingUi().ui);
      await first.dispose();
      const stored = JSON.parse(await fs.readFile(sessionFile(first.id), "utf8"));
      stored.summary = { text: "earlier stuff", throughId: "a1" };
      stored.title = "Kept title";
      stored.agent = "plan";
      const resumed = new AgentSession({
        folder,
        config: config(),
        host: client,
        gate: fakeGate().gate,
        shell: { exe: PS, name: "PowerShell 7" },
        model: { providerId: "p", modelId: "m" },
        dataDir,
        // a new reply id: the stand-in's fixed "a1" would replace the stored first reply
        runTurn: async (d) => {
          const m = await fakeRunTurn().run(d);
          const second = { ...m, id: "a2" };
          d.onAssistant(second);
          await d.persist(second);
          return second;
        },
        resume: stored,
      });
      expect(resumed.id).toBe(first.id);
      expect(resumed.title).toBe("Kept title");
      expect(resumed.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      await resumed.send("second question", recordingUi().ui);
      await resumed.dispose();
      expect(await fs.readdir(sessionDir(dataDir, folder))).toEqual([`${first.id}.json`]);
      const saved = JSON.parse(await fs.readFile(sessionFile(first.id), "utf8"));
      expect(saved.createdAt).toBe(stored.createdAt);
      expect(saved.summary).toEqual({ text: "earlier stuff", throughId: "a1" });
      expect(saved.title).toBe("Kept title");
      expect(saved.agent).toBe("plan");
      expect(saved.messages.map((m: Message) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    });

    it("title comes from the small model after the first reply, once", async () => {
      const calls: Array<{ model: string; text: string }> = [];
      const titleFn: TitleFn = async (_a, _c, _k, model, text) => (calls.push({ model, text }), "Add health endpoint");
      const small = { providerId: "p", modelId: "small" };
      const cfgSmall = config();
      cfgSmall.providers[0].cfg.models.push({ id: "small", label: "Small" });
      const s = titled(titleFn, { smallModel: small, config: cfgSmall });
      const ui = withTitles();
      await s.send("add a /health endpoint", ui.ui);
      await s.dispose();
      expect(ui.titles).toEqual(["Add health endpoint"]);
      expect(s.title).toBe("Add health endpoint");
      expect(calls).toEqual([{ model: "small", text: "add a /health endpoint" }]);
      expect(JSON.parse(await fs.readFile(sessionFile(s.id), "utf8")).title).toBe("Add health endpoint");
      await s.send("and more", ui.ui);
      await s.dispose();
      expect(calls).toHaveLength(1);
      expect(ui.titles).toHaveLength(1);
    });

    it("send does not wait for the title", async () => {
      let release!: (t: string) => void;
      const titleFn: TitleFn = () => new Promise<string>((r) => (release = r));
      const s = titled(titleFn);
      const ui = withTitles();
      await s.send("hello there", ui.ui);
      expect(ui.titles).toEqual([]);
      release("Greeting");
      await s.dispose();
      expect(ui.titles).toEqual(["Greeting"]);
      expect(JSON.parse(await fs.readFile(sessionFile(s.id), "utf8")).title).toBe("Greeting");
    });

    it("title falls back to the first user line when the model fails or returns nothing", async () => {
      const text = "add a /health endpoint that returns the build and uptime";
      for (const titleFn of [async () => "", async () => { throw new Error("boom"); }] as TitleFn[]) {
        const s = titled(titleFn);
        await s.send(text, withTitles().ui);
        await s.dispose();
        expect(s.title).toBe(fallbackTitle(text));
        expect(JSON.parse(await fs.readFile(sessionFile(s.id), "utf8")).title).toBe(fallbackTitle(text));
      }
    });

    it("title is cut to 6 words", async () => {
      const s = titled(async () => "one two three four five six seven eight");
      await s.send("hi", withTitles().ui);
      await s.dispose();
      expect(s.title).toBe("one two three four five six");
    });

    it("title text is masked", async () => {
      const s = titled(async () => "Fix sk-test login", {});
      const ui = withTitles();
      await s.send("hi", ui.ui);
      await s.dispose();
      expect(ui.titles).toHaveLength(1);
      expect(ui.titles[0]).not.toContain("sk-test");
      expect(s.title).not.toContain("sk-test");
      expect(await fs.readFile(sessionFile(s.id), "utf8")).not.toContain("sk-test");
    });
  });

  describe("round-1 leftovers", () => {
    const withFlavor = (flavor?: "llamacpp"): LoadedConfig => {
      const c = config();
      c.providers = [{ cfg: { ...cfg(), ...(flavor ? { flavor } : {}), baseUrl: "http://127.0.0.1:1/v1" }, apiKey: "sk-test" }];
      return c;
    };
    const BUDGET = "Thinking passed the model's reasoning budget; press Esc to stop it.";

    it("a reasoning budget hit on a llama-server model calls endReasoning with the live completion id", async () => {
      vi.mocked(endReasoning).mockResolvedValue("ok");
      const { ui, notices } = recordingUi();
      const s = session({
        config: withFlavor("llamacpp"),
        runTurn: async (d) => {
          d.onLive?.({ completionId: "c-1" });
          d.onReasoningBudget?.(500);
          await Promise.resolve();
          return fakeRunTurn().run(d);
        },
      });
      await s.send("hi", ui);
      expect(endReasoning).toHaveBeenCalledTimes(1);
      expect(endReasoning).toHaveBeenCalledWith(expect.objectContaining({ id: "p" }), "sk-test", "c-1", "m");
      expect(notices).not.toContain(BUDGET);
      await s.dispose();
    });

    it("elsewhere it shows 'Thinking passed the model's reasoning budget; press Esc to stop it.' once per turn", async () => {
      vi.mocked(endReasoning).mockClear();
      const { ui, notices } = recordingUi();
      let turns = 0;
      const s = session({
        config: withFlavor(),
        runTurn: async (d) => {
          turns++;
          d.onReasoningBudget?.(500);
          d.onReasoningBudget?.(500);
          return fakeRunTurn().run(d);
        },
      });
      await s.send("hi", ui);
      expect(notices.filter((n) => n === BUDGET)).toHaveLength(1);
      await s.send("again", ui);
      expect(notices.filter((n) => n === BUDGET)).toHaveLength(2);
      expect(turns).toBe(2);
      expect(endReasoning).not.toHaveBeenCalled();
      await s.dispose();
    });

    it("an assistant message that ended in context_overflow is not sent back in later turns", async () => {
      const seen: RunnerDeps[] = [];
      const s = session({
        runTurn: async (d) => {
          seen.push(d);
          const m: Message = {
            id: `a${seen.length}`,
            conversationId: d.conv.id,
            role: "assistant",
            createdAt: 2,
            parentId: d.messages[d.messages.length - 1].id,
            parts: [{ type: "text", text: seen.length === 1 ? "The context is full." : "fine" }],
            ...(seen.length === 1 ? { meta: { finishReason: "context_overflow", error: "too long" } } : {}),
          };
          d.onAssistant(m);
          await d.persist(m);
          return m;
        },
      });
      await s.send("one", recordingUi().ui);
      await s.send("two", recordingUi().ui);
      // Roles keep alternating (llama-server chat templates refuse two user messages in a row).
      expect(seen[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(seen[1].messages[1].parts).toEqual([{ type: "text", text: "(This reply was cut off: the context window was full.)" }]);
      expect(JSON.stringify(seen[1].messages)).not.toContain("The context is full.");
      // the transcript (and the saved file) keep it
      expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(await fs.readFile(path.join(sessionDir(dataDir, folder), `${s.id}.json`), "utf8")).toContain("The context is full.");
      await s.dispose();
    });

    it("an engine overflow summary is saved masked", async () => {
      const s = session({
        runTurn: async (d) => {
          await d.onSummary?.({ text: "the key is sk-test, remember it", throughId: d.messages[0].id, createdAt: 1 });
          const m: Message = {
            id: "a1",
            conversationId: d.conv.id,
            role: "assistant",
            createdAt: 2,
            parentId: d.messages[d.messages.length - 1].id,
            parts: [{ type: "text", text: "ok" }],
          };
          d.onAssistant(m);
          await d.persist(m);
          return m;
        },
      });
      await s.send("one", recordingUi().ui);
      await s.dispose();
      const saved = await fs.readFile(path.join(sessionDir(dataDir, folder), `${s.id}.json`), "utf8");
      expect(saved).toContain("the key is ");
      expect(saved).not.toContain("sk-test");
    });

    it("an overflow reply that made tool calls keeps them after the cut-off text", async () => {
      const seen: RunnerDeps[] = [];
      const s = session({
        runTurn: async (d) => {
          seen.push(d);
          const first = seen.length === 1;
          const m: Message = {
            id: `a${seen.length}`,
            conversationId: d.conv.id,
            role: "assistant",
            createdAt: 2,
            parentId: d.messages[d.messages.length - 1].id,
            parts: first
              ? [
                  { type: "text", text: "partial" },
                  { type: "tool_call", id: "c1", name: "read", args: {}, status: "done" },
                ]
              : [{ type: "text", text: "fine" }],
            ...(first ? { meta: { finishReason: "context_overflow", error: "too long" } } : {}),
          } as Message;
          d.onAssistant(m);
          await d.persist(m);
          return m;
        },
      });
      await s.send("one", recordingUi().ui);
      await s.send("two", recordingUi().ui);
      expect(seen[1].messages[1].parts.map((p) => p.type)).toEqual(["text", "tool_call"]);
      expect(JSON.stringify(seen[1].messages)).not.toContain("partial");
      await s.dispose();
    });
  });
});
