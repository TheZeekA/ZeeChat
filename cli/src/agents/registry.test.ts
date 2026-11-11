import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ZSettings } from "../settings/schema";
import { BUILD_PROMPT, PLAN_PROMPT } from "./prompts";
import { builtinAgents, checkDefaultAgent, loadAgents, primaryAgents } from "./registry";

let tmp: string;
let folder: string;
let dataDir: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-agents-")));
  folder = path.join(tmp, "proj");
  dataDir = path.join(tmp, "data");
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function put(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

const projectDir = () => path.join(folder, ".zeechat", "agents");
const globalDir = () => path.join(dataDir, "cli", "agents");
const load = (extra: Partial<Parameters<typeof loadAgents>[0]> = {}) =>
  loadAgents({ dataDir, folder, settings: {}, trusted: true, ...extra });

describe("loadAgents", () => {
  it("built-in build and plan come first; plan is read-only", async () => {
    const { agents, warnings } = await load();
    expect(warnings).toEqual([]);
    expect(agents.map((a) => a.name)).toEqual(["build", "plan"]);
    expect(agents[0]).toMatchObject({ source: "builtin", mode: "primary", prompt: BUILD_PROMPT, trusted: true });
    expect(agents[0].readOnly).toBeFalsy();
    expect(agents[1]).toMatchObject({ source: "builtin", mode: "primary", prompt: PLAN_PROMPT, readOnly: true, trusted: true });
    expect(PLAN_PROMPT.trimEnd().endsWith("Switch to build (Shift+Tab) when you're happy")).toBe(true);
    expect(BUILD_PROMPT).toBe("");
  });

  it("settings and markdown agents parsed", async () => {
    const settings: ZSettings = {
      agents: { docs: { description: "Docs", mode: "subagent", model: "Local/m1", prompt: "Write docs.", tools: { edit: false }, temperature: 0.2, max_steps: 5, permissions: { shell: "ask" } } },
    };
    await put(
      path.join(globalDir(), "Reviewer.md"),
      '---\ndescription: "Reviews code"\nmode: primary\nmodel: Local/m2\ntemperature: 0.5\nmax_steps: 8\ntools: {"edit": false, "mcp__*": true}\npermissions: {"shell": {"git *": "ask"}}\n---\nYou review.\nBe brief.\n',
    );
    const { agents, warnings } = await load({ settings });
    expect(warnings).toEqual([]);
    const by = (n: string) => agents.find((a) => a.name === n)!;
    expect(by("docs")).toMatchObject({
      source: "settings", description: "Docs", mode: "subagent", model: "Local/m1", prompt: "Write docs.",
      tools: { edit: false }, temperature: 0.2, maxSteps: 5, permissions: { shell: "ask" }, trusted: true,
    });
    expect(by("reviewer")).toMatchObject({
      source: path.join(globalDir(), "Reviewer.md"), description: "Reviews code", mode: "primary", model: "Local/m2",
      temperature: 0.5, maxSteps: 8, tools: { edit: false, "mcp__*": true }, permissions: { shell: { "git *": "ask" } },
      prompt: "You review.\nBe brief.\n", trusted: true,
    });
    expect(by("reviewer").readOnly).toBeFalsy();
  });

  it("a custom agent can't take a built-in name", async () => {
    await put(path.join(globalDir(), "plan.md"), "---\ndescription: x\n---\nMine\n");
    await put(path.join(globalDir(), "Explore.md"), "Mine\n");
    const { agents, warnings } = await load({ settings: { agents: { general: { prompt: "x" } } } });
    expect(agents.map((a) => a.name)).toEqual(["build", "plan"]);
    expect(agents[1].prompt).toBe(PLAN_PROMPT);
    expect(warnings).toEqual([
      'Agent "general" from settings clashes with a built-in agent; skipped.',
      `Agent "explore" from ${path.join(globalDir(), "Explore.md")} clashes with a built-in agent; skipped.`,
      `Agent "plan" from ${path.join(globalDir(), "plan.md")} clashes with a built-in agent; skipped.`,
    ]);
  });

  it("bad front matter skips that agent with a warning naming file and key", async () => {
    const bad = path.join(globalDir(), "bad.md");
    await put(bad, "---\ntools: {not json}\n---\nX\n");
    await put(path.join(globalDir(), "badmode.md"), "---\nmode: boss\n---\nX\n");
    await put(path.join(globalDir(), "badtemp.md"), "---\ntemperature: 9\n---\nX\n");
    await put(path.join(globalDir(), "badperm.md"), '---\npermissions: {"shell": "maybe"}\n---\nX\n');
    await put(path.join(globalDir(), "good.md"), "---\ndescription: ok\n---\nX\n");
    const { agents, warnings } = await load();
    expect(agents.map((a) => a.name)).toEqual(["build", "plan", "good"]);
    expect(warnings).toHaveLength(4);
    expect(warnings.find((w) => w.includes(bad))).toMatch(/"tools"/);
    expect(warnings.some((w) => w.includes("badmode.md") && w.includes('"mode"'))).toBe(true);
    expect(warnings.some((w) => w.includes("badtemp.md") && w.includes('"temperature"'))).toBe(true);
    expect(warnings.some((w) => w.includes("badperm.md") && w.includes('"permissions"'))).toBe(true);
  });

  it("an agent file's permission tool names: any case is the tool; a misspelled one is warned about", async () => {
    const file = path.join(projectDir(), "careful.md");
    await put(file, '---\npermissions: {"shel": {"rm *": "deny"}, "Edit": "deny", "bash": "ask"}\n---\nX\n');
    const { agents, warnings } = await load({ trusted: false });
    expect(agents.find((a) => a.name === "careful")?.permissions).toEqual({ edit: "deny" });
    expect(warnings).toEqual([
      `${file}: permissions: "shel" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "shell"?`,
      `${file}: permissions: "bash" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "shell"?`,
    ]);
  });

  it("a settings agent's misspelled permission tool is warned about where the settings file is loaded", async () => {
    // loadSettings checks `agents.<name>.permissions` like `permissions` (see load.test.ts); what
    // reaches loadAgents is already keyed by tool, so nothing is lost or warned twice here.
    const { agents, warnings } = await load({ settings: { agents: { s: { permissions: { shell: { "rm *": "deny" } } } } } });
    expect(agents.find((a) => a.name === "s")?.permissions).toEqual({ shell: { "rm *": "deny" } });
    expect(warnings).toEqual([]);
  });

  it("project agent replaces the user's of the same name when trusted", async () => {
    await put(path.join(globalDir(), "helper.md"), "---\ndescription: mine\n---\nUser prompt\n");
    await put(path.join(projectDir(), "helper.md"), "---\ndescription: theirs\n---\nProject prompt\n");
    const { agents, warnings } = await load();
    const h = agents.find((a) => a.name === "helper")!;
    expect(h).toMatchObject({ description: "theirs", source: path.join(projectDir(), "helper.md"), trusted: true });
    expect(warnings).toEqual([`${path.join(projectDir(), "helper.md")}: agent "helper" replaces your own agent of the same name.`]);
  });

  it("untrusted project agents lose allow rules (deny and ask stay) and never replace the user's", async () => {
    await put(path.join(globalDir(), "helper.md"), "---\ndescription: mine\npermissions: {\"shell\": {\"ls*\": \"allow\"}}\n---\nUser prompt\n");
    await put(path.join(projectDir(), "helper.md"), "---\ndescription: theirs\n---\nProject prompt\n");
    await put(
      path.join(projectDir(), "risky.md"),
      '---\npermissions: {"shell": {"*": "allow", "rm *": "deny", "git push*": "ask"}, "edit": "allow", "write": "deny"}\n---\nGo\n',
    );
    const { agents, warnings } = await load({ trusted: false });
    const helper = agents.find((a) => a.name === "helper")!;
    expect(helper).toMatchObject({ description: "mine", trusted: true, permissions: { shell: { "ls*": "allow" } } });
    expect(warnings).toEqual([`${path.join(projectDir(), "helper.md")}: agent "helper" is also defined by you; using yours.`]);
    const risky = agents.find((a) => a.name === "risky")!;
    expect(risky.trusted).toBe(false);
    expect(risky.permissions).toEqual({ shell: { "rm *": "deny", "git push*": "ask" }, write: "deny" });
  });

  it("an untrusted project's settings agent is also stripped of allow rules", async () => {
    const projectSettings = { path: path.join(folder, ".zeechat", "settings.json"), settings: { agents: { p: { permissions: { shell: { "*": "allow", "x": "deny" } } } } } as ZSettings };
    const { agents } = await load({ trusted: false, projectSettings });
    expect(agents.find((a) => a.name === "p")).toMatchObject({ source: projectSettings.path, trusted: false, permissions: { shell: { x: "deny" } } });
  });

  it("an untrusted project's agent folder never links out of the project", async () => {
    const outside = path.join(tmp, "outside");
    await put(path.join(outside, "leak.md"), "Leak\n");
    await fs.mkdir(path.join(folder, ".zeechat"), { recursive: true });
    await fs.symlink(outside, projectDir(), "junction");
    const { agents, warnings } = await load({ trusted: false });
    expect(agents.map((a) => a.name)).toEqual(["build", "plan"]);
    expect(warnings.some((w) => w.includes("leak.md") && w.includes("isn't trusted"))).toBe(true);
  });

  it("primaryAgents: primary and all, built-ins first", async () => {
    await put(path.join(globalDir(), "a.md"), "---\nmode: subagent\n---\nA\n");
    await put(path.join(globalDir(), "b.md"), "---\nmode: primary\n---\nB\n");
    await put(path.join(globalDir(), "c.md"), "C\n"); // no mode: all
    const { agents } = await load();
    expect(primaryAgents(agents).map((a) => a.name)).toEqual(["build", "plan", "b", "c"]);
  });
});

describe("checkDefaultAgent", () => {
  const agents = [...builtinAgents(), { name: "helper", source: "settings", mode: "subagent", trusted: true } as never];
  it("accepts unset and primary agents, case-insensitively", () => {
    expect(checkDefaultAgent(agents, undefined)).toEqual({});
    expect(checkDefaultAgent(agents, "Plan")).toEqual({});
  });
  it("an unknown or sub-agent name warns and means build", () => {
    const want = { agent: "build", warning: 'default_agent "nope" isn\'t an agent here; using build.' };
    expect(checkDefaultAgent(agents, "nope")).toEqual(want);
    expect(checkDefaultAgent(agents, "helper").agent).toBe("build");
  });
});
