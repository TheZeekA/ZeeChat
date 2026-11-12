import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setHost } from "@tauri-apps/api/core";
import type { RunnerDeps } from "../../../src/engine/runner";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { Message, ProviderConfig } from "../../../src/engine/types";
import { builtinAgents, type AgentDef } from "../agents/registry";
import { PLAN_PROMPT } from "../agents/prompts";
import { PLAN_SHELL_REFUSAL } from "../agents/readOnly";
import type { LoadedConfig } from "../config/load";
import { HostClient } from "../host/client";
import { createFakeHost } from "../host/fakeHost";
import { Gate } from "../permissions/gate";
import type { RuleLayer } from "../permissions/rules";
import { PermissionStore } from "../permissions/store";
import type { PermissionGate, PromptRequest } from "../permissions/types";
import type { ZSettings } from "../settings/schema";
import { windowsPowerShellPath } from "../tools/shell";
import { startMcp, stopMcp } from "./mcp";
import { AgentSession, sessionDir, type AgentSessionOptions, type SessionUi } from "./session";

const PS = windowsPowerShellPath();
const G = "C:/Users/me/AppData/Roaming/com.zeechat.app/zeechat-terminal-settings.json";

let tmp: string;
let folder: string;
let dataDir: string;
let client: HostClient;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-agents-")));
  folder = path.join(tmp, "Proj");
  dataDir = path.join(tmp, "data");
  await fs.mkdir(folder);
  client = new HostClient(
    createFakeHost((req, h) => {
      if (req.cmd === "mcp_start") return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
      if (req.cmd === "mcp_stop") return h.reply(req.id, null);
      if (req.cmd === "get_secret") return h.reply(req.id, JSON.stringify({}));
      h.fail(req.id, "unknown", req.cmd);
    }).proc,
  );
  setHost(client);
});

afterEach(async () => {
  await stopMcp(config());
  setHost(undefined);
  await client.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

const allowAll: PermissionGate = {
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
    models: [
      { id: "m", label: "Model M" },
      { id: "big", label: "Big" },
    ],
  };
  return {
    settings: normalizeSettings({
      tools: { calculator: { enabled: false } },
      mcpServers: [{ id: "srv", name: "Server", command: "C:\\fake\\srv.exe", args: [], env: {}, envKeys: [], enabled: true }],
    }),
    providers: [{ cfg, apiKey: "sk-test" }],
  };
}

function recordingUi() {
  const notices: string[] = [];
  const ui: SessionUi = { onAssistant: () => {}, onToolMessage: () => {}, onNotice: (t) => notices.push(t) };
  return { ui, notices };
}

function fakeRunTurn() {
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

const custom = (a: Partial<AgentDef> & { name: string }): AgentDef => ({ source: "settings", mode: "primary", trusted: true, ...a });

async function realGate(layers: RuleLayer[]) {
  const store = new PermissionStore(path.join(tmp, "data", "cli", "permissions.json"));
  await store.load();
  const asked: PromptRequest[] = [];
  const gate = new Gate(folder, store, async (req) => (asked.push(req), { option: "deny" }), { layers });
  return { gate, store, asked };
}

function session(opts: Partial<AgentSessionOptions> = {}) {
  return new AgentSession({
    folder,
    config: config(),
    host: client,
    gate: allowAll,
    shell: { exe: PS, name: "PowerShell 7" },
    model: { providerId: "p", modelId: "m" },
    dataDir,
    runTurn: fakeRunTurn().run,
    env: { date: "2026-11-12", os: "Windows 11", isGitRepo: false },
    ...opts,
  });
}

const names = (d: RunnerDeps) => d.tools.map((t) => t.definition.name);
const shellOf = (d: RunnerDeps) => d.tools.find((t) => t.definition.name === "shell")!;

describe("AgentSession with agents", () => {
  it("starts in build (or settings default_agent) and exposes the agent", async () => {
    const s = session();
    expect(s.agent.name).toBe("build");
    await s.dispose();
    const p = session({ agents: builtinAgents(), settings: { default_agent: "plan" } as ZSettings });
    expect(p.agent.name).toBe("plan");
    await p.dispose();
    const q = session({ agents: builtinAgents(), agent: "build", settings: { default_agent: "plan" } as ZSettings });
    expect(q.agent.name).toBe("build");
    await q.dispose();
  });

  it("setAgent switches, and returns error text for an unknown or sub-agent-only name", async () => {
    const s = session({ agents: [...builtinAgents(), custom({ name: "helper", mode: "subagent" })] });
    expect(s.setAgent("plan")).toBeUndefined();
    expect(s.agent.name).toBe("plan");
    expect(s.setAgent("nope")).toMatch(/nope/);
    expect(s.setAgent("helper")).toMatch(/helper/);
    expect(s.agent.name).toBe("plan");
    await s.dispose();
  });

  it("plan has no edit or write tool and no MCP tools", async () => {
    await startMcp(config(), undefined, process.env, { changedBy: {} });
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), agent: "plan", runTurn: run });
    await s.send("look around", recordingUi().ui);
    expect(names(seen[0])).toEqual(expect.arrayContaining(["read", "list", "glob", "grep", "shell", "fetch_url", "web_search"]));
    expect(names(seen[0])).not.toContain("edit");
    expect(names(seen[0])).not.toContain("write");
    expect(names(seen[0]).some((n) => n.startsWith("mcp__"))).toBe(false);
    expect(seen[0].systemPrompt!.endsWith(PLAN_PROMPT)).toBe(true);
    await s.dispose();
  });

  it("plan's shell refuses npm test even with an allow rule, and runs git status only with one", async () => {
    const without = await realGate([]);
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), agent: "plan", runTurn: run, gate: without.gate });
    await s.send("status?", recordingUi().ui);
    const ctx = { settings: config().settings };
    expect(await shellOf(seen[0]).run({ command: "git status" }, ctx)).toBe(PLAN_SHELL_REFUSAL);
    await s.dispose();
    expect(without.asked).toEqual([]);

    const withRule = await realGate([{ source: G, trusted: true, rules: { shell: { "git status*": "allow", "npm test*": "allow" } } }]);
    const s2 = session({ agents: builtinAgents(), agent: "plan", runTurn: run, gate: withRule.gate });
    await s2.send("status?", recordingUi().ui);
    expect(await shellOf(seen[1]).run({ command: "npm test" }, ctx)).toBe(PLAN_SHELL_REFUSAL);
    expect(await shellOf(seen[1]).run({ command: "git status; Remove-Item x" }, ctx)).toBe(PLAN_SHELL_REFUSAL);
    const out = await shellOf(seen[1]).run({ command: "git status" }, ctx);
    expect(out).not.toBe(PLAN_SHELL_REFUSAL);
    expect(out).not.toMatch(/declined|not allowed/);
    expect(withRule.asked).toEqual([]);
    await s2.dispose();
  });

  it("plan stays read-only with auto-approve on: no edit or write, and its shell ignores auto", async () => {
    const store = new PermissionStore(path.join(tmp, "data", "cli", "permissions.json"));
    await store.load();
    const asked: PromptRequest[] = [];
    const gate = new Gate(folder, store, async (req) => (asked.push(req), { option: "deny" }), { trusted: true });
    await gate.setAutoApprove(true);
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), agent: "plan", runTurn: run, gate });
    await s.send("look", recordingUi().ui);
    expect(names(seen[0])).not.toContain("edit");
    expect(names(seen[0])).not.toContain("write");
    const ctx = { settings: config().settings };
    expect(await shellOf(seen[0]).run({ command: "git status" }, ctx)).toBe(PLAN_SHELL_REFUSAL);
    expect(await shellOf(seen[0]).run({ command: "Remove-Item x" }, ctx)).toBe(PLAN_SHELL_REFUSAL);
    expect(asked).toEqual([]);
    await s.dispose();
  });

  it('tools {"mcp__*": false} drops the MCP tools; false removes a named tool', async () => {
    await startMcp(config(), undefined, process.env, { changedBy: {} });
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: [...builtinAgents(), custom({ name: "quiet", tools: { "mcp__*": false, write: false } })], agent: "quiet", runTurn: run });
    await s.send("hi", recordingUi().ui);
    expect(names(seen[0]).some((n) => n.startsWith("mcp__"))).toBe(false);
    expect(names(seen[0])).not.toContain("write");
    expect(names(seen[0])).toContain("edit");
    await s.dispose();

    // build keeps them
    const b = session({ agents: builtinAgents(), runTurn: run });
    await b.send("hi", recordingUi().ui);
    expect(names(seen[1])).toContain("mcp__srv__lookup");
    await b.dispose();
  });

  it("tools names are not case-sensitive: {\"Edit\": false} turns edit off", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: [...builtinAgents(), custom({ name: "quiet", tools: { Edit: false, WRITE: false } })], agent: "quiet", runTurn: run });
    await s.send("hi", recordingUi().ui);
    expect(names(seen[0])).not.toContain("edit");
    expect(names(seen[0])).not.toContain("write");
    expect(names(seen[0])).toContain("read");
    await s.dispose();
  });

  it("the agent's prompt comes after the project instructions; build adds nothing", async () => {
    const { run, seen } = fakeRunTurn();
    const agents = [...builtinAgents(), custom({ name: "rev", prompt: "You review code." })];
    const instructions = { text: "Use tabs.", files: [] };
    const s = session({ agents, agent: "rev", runTurn: run, instructions });
    await s.send("hi", recordingUi().ui);
    const sys = seen[0].systemPrompt!;
    expect(sys.indexOf("Use tabs.")).toBeGreaterThan(0);
    expect(sys.indexOf("You review code.")).toBeGreaterThan(sys.indexOf("Use tabs."));
    expect(sys.endsWith("You review code.")).toBe(true);
    await s.dispose();

    const b = session({ agents, runTurn: run, instructions });
    await b.send("hi", recordingUi().ui);
    expect(seen[1].systemPrompt!.endsWith("Use tabs.")).toBe(true);
    await b.dispose();
  });

  it("SendOptions.agent applies to one turn only", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), runTurn: run });
    await s.send("plan it", recordingUi().ui, { agent: "plan" });
    await s.send("now do it", recordingUi().ui);
    expect(names(seen[0])).not.toContain("edit");
    expect(names(seen[1])).toContain("edit");
    expect(seen[0].systemPrompt).toContain(PLAN_PROMPT);
    expect(seen[1].systemPrompt).not.toContain(PLAN_PROMPT);
    expect(s.agent.name).toBe("build");
    await s.dispose();
  });

  it("SendOptions.agent with an unknown name: a notice, and the active agent runs", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), runTurn: run });
    const { ui, notices } = recordingUi();
    await s.send("hi", ui, { agent: "ghost" });
    expect(notices.some((n) => n.includes("ghost"))).toBe(true);
    expect(names(seen[0])).toContain("edit");
    await s.dispose();
  });

  it("agent permissions: its deny beats a global allow; an untrusted agent's allow is ignored", async () => {
    const { gate, asked } = await realGate([{ source: G, trusted: true, rules: { shell: { "npm test*": "allow" } } }]);
    const agents = [
      ...builtinAgents(),
      custom({ name: "strict", permissions: { shell: { "npm*": "deny" } } }),
      custom({ name: "loose", source: "C:/proj/.zeechat/agents/loose.md", trusted: false, permissions: { shell: { "git push*": "allow" } } }),
    ];
    const s = session({ agents, agent: "strict", gate });
    expect((await gate.askShell("npm test")).kind).toBe("deny");
    expect(gate.listRules().some((r) => r.pattern === "npm*" && r.effect === "deny" && /strict/.test(r.source))).toBe(true);

    expect(s.setAgent("loose")).toBeUndefined();
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(gate.wouldAllowShell("git push")).toBe(false);
    expect((await gate.askShell("git push")).kind).toBe("deny");
    expect(asked).toHaveLength(1);

    expect(s.setAgent("build")).toBeUndefined();
    expect(gate.listRules().some((r) => /loose|strict/.test(r.source))).toBe(false);
    await s.dispose();
  });

  it("updateAgents: a reload to safe settings takes the active project agent's allow rules away now", async () => {
    const { gate, asked } = await realGate([]);
    const src = "C:/proj/zeechat-terminal-settings.json";
    const trusted = [...builtinAgents(), custom({ name: "pusher", source: src, permissions: { shell: { "git push*": "allow" } } })];
    const s = session({ agents: trusted, agent: "pusher", gate });
    expect(await gate.askShell("git push")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);

    // The same agent as safe settings load it: untrusted, its allow rule dropped.
    expect(s.updateAgents([...builtinAgents(), custom({ name: "pusher", source: src, trusted: false, permissions: { shell: {} } })])).toEqual([]);
    expect(s.agent.name).toBe("pusher");
    expect(s.agent.trusted).toBe(false);
    expect((await gate.askShell("git push")).kind).toBe("deny");
    expect(asked).toHaveLength(1);
    await s.dispose();
  });

  it("updateAgents: an active agent that went away falls back to build, with a notice", async () => {
    const { gate } = await realGate([]);
    const s = session({ agents: [...builtinAgents(), custom({ name: "strict", permissions: { fetch_url: "deny" } })], agent: "strict", gate });
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("deny");
    expect(s.updateAgents(builtinAgents())).toEqual(['The agent "strict" is no longer defined; using build.']);
    expect(s.agent.name).toBe("build");
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("allow");
    await s.dispose();
  });

  it("a one-turn agent's rules apply during that turn only", async () => {
    const { gate } = await realGate([]);
    const agents = [...builtinAgents(), custom({ name: "strict", permissions: { fetch_url: "deny" } })];
    let during: string | undefined;
    const run = async (deps: RunnerDeps): Promise<Message> => {
      during = (await gate.askTool("fetch_url", "https://x")).kind;
      return fakeRunTurn().run(deps);
    };
    const s = session({ agents, gate, runTurn: run });
    await s.send("hi", recordingUi().ui, { agent: "strict" });
    expect(during).toBe("deny");
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("allow");
    await s.dispose();
  });

  it("a turn that ends after a newer session took over the gate leaves the newer session's agent rules", async () => {
    const { gate } = await realGate([]);
    const agents = [...builtinAgents(), custom({ name: "strict", permissions: { fetch_url: "deny" } }), custom({ name: "other", permissions: { web_search: "deny" } })];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const run = async (deps: RunnerDeps): Promise<Message> => {
      await held;
      return fakeRunTurn().run(deps);
    };
    const old = session({ agents, agent: "strict", gate, runTurn: run, disposeTimeoutMs: 10 });
    const turn = old.send("hi", recordingUi().ui);
    await new Promise((r) => setTimeout(r, 20));
    await old.dispose();
    const fresh = session({ agents, agent: "other", gate });
    release();
    await turn;
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("allow");
    expect((await gate.askTool("web_search", "q")).kind).toBe("deny");
    // the old session's setAgent no longer moves the gate either
    old.setAgent("strict");
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("allow");
    await fresh.dispose();
  });

  it("plan keeps no lsp_* tool that isn't on its list", () => {
    // Read-only LSP tools join PLAN_TOOLS by name when they exist; nothing is let in by prefix.
    const s = session({ agents: builtinAgents(), agent: "plan" });
    const fake = { definition: { name: "lsp_rename", description: "", parameters: { type: "object", properties: {} } }, run: async () => "" };
    (s as unknown as { baseTools: unknown[] }).baseTools.push(fake);
    const tools = (s as unknown as { tools(): { definition: { name: string } }[] }).tools();
    expect(tools.map((t) => t.definition.name)).not.toContain("lsp_rename");
    return s.dispose();
  });

  it("max_steps reaches the runner as maxToolRounds; temperature reaches conv params", async () => {
    const { run, seen } = fakeRunTurn();
    const agents = [...builtinAgents(), custom({ name: "short", maxSteps: 3, temperature: 0.1 })];
    const s = session({ agents, agent: "short", runTurn: run });
    await s.send("hi", recordingUi().ui);
    expect(seen[0].maxToolRounds).toBe(3);
    expect(seen[0].conv.params?.temperature).toBe(0.1);
    s.setAgent("build");
    await s.send("again", recordingUi().ui);
    expect(seen[1].maxToolRounds).toBe(200);
    expect(seen[1].conv.params?.temperature).toBeUndefined();
    await s.dispose();
  });

  it("an agent's model is used for its turns; an unknown model: a notice and the session model", async () => {
    const { run, seen } = fakeRunTurn();
    const agents = [...builtinAgents(), custom({ name: "heavy", model: "Prov/big" }), custom({ name: "lost", model: "Prov/nope" })];
    const s = session({ agents, agent: "heavy", runTurn: run });
    await s.send("hi", recordingUi().ui);
    expect(seen[0].conv.modelId).toBe("big");
    expect(s.currentModel).toEqual({ providerId: "p", modelId: "m" });
    // an explicit one-turn model (a custom command's) still wins
    await s.send("hi", recordingUi().ui, { model: { providerId: "p", modelId: "m" } });
    expect(seen[1].conv.modelId).toBe("m");
    s.setAgent("lost");
    const { ui, notices } = recordingUi();
    await s.send("hi", ui);
    expect(seen[2].conv.modelId).toBe("m");
    expect(notices.some((n) => n.includes("Prov/nope"))).toBe(true);
    await s.dispose();
  });

  it("the system prompt is rebuilt only when the agent changes", async () => {
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), runTurn: run });
    await s.send("a", recordingUi().ui);
    await s.send("b", recordingUi().ui);
    expect(seen[1].systemPrompt).toBe(seen[0].systemPrompt);
    s.setAgent("plan");
    await s.send("c", recordingUi().ui);
    expect(seen[2].systemPrompt).not.toBe(seen[0].systemPrompt);
    s.setAgent("build");
    await s.send("d", recordingUi().ui);
    expect(seen[3].systemPrompt).toBe(seen[0].systemPrompt);
    await s.dispose();
  });

  it("the saved session records the active agent, and a resumed one starts in it", async () => {
    const s = session({ agents: builtinAgents() });
    s.setAgent("plan");
    await s.send("hi", recordingUi().ui);
    await s.dispose();
    const file = path.join(sessionDir(dataDir, folder), `${s.id}.json`);
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    expect(saved.agent).toBe("plan");

    const r = session({ agents: builtinAgents(), resume: saved });
    expect(r.agent.name).toBe("plan");
    await r.dispose();
  });
});

describe("AgentSession with skills", () => {
  const skillsOpts = (trusted = true) => ({
    userDir: path.join(dataDir, "cli", "skills"),
    projectDir: path.join(folder, ".zeechat", "skills"),
    projectTrusted: () => trusted,
  });
  const addSkill = async (root: string, name: string, description: string) => {
    await fs.mkdir(path.join(root, name), { recursive: true });
    await fs.writeFile(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}\n`);
  };

  it("lists skills in the prompt, offers the tool (also in plan), and keeps the prompt stable within the session", async () => {
    const opts = skillsOpts();
    await addSkill(opts.userDir, "pdf", "Works with PDFs");
    const { run, seen } = fakeRunTurn();
    const s = session({ agents: builtinAgents(), agent: "plan", runTurn: run, skills: opts });
    await addSkill(opts.userDir, "late", "Added after start");
    await s.send("hi", recordingUi().ui);
    await s.send("again", recordingUi().ui);
    expect(names(seen[0])).toContain("skill");
    expect(seen[0].systemPrompt).toContain("- pdf: Works with PDFs");
    expect(seen[0].systemPrompt).not.toContain("late");
    expect(seen[1].systemPrompt).toBe(seen[0].systemPrompt);
    const out = await seen[0].tools.find((t) => t.definition.name === "skill")!.run({ name: "pdf" }, { settings: config().settings });
    expect(out).toContain("Body of pdf");
    await s.dispose();
  });

  it("with no skills there is no section and no tool; untrusted project skills are not offered", async () => {
    const opts = skillsOpts(false);
    await addSkill(opts.projectDir, "theirs", "Shipped by the repo");
    const { run, seen } = fakeRunTurn();
    const s = session({ runTurn: run, skills: opts });
    await s.send("hi", recordingUi().ui);
    expect(names(seen[0])).not.toContain("skill");
    expect(seen[0].systemPrompt).not.toContain("Skills:");
    expect(s.skillList.notOffered.map((n) => n.name)).toEqual(["theirs"]);
    await s.dispose();
  });
});
