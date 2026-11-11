import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Gate, SAVED_SOURCE, shellFamilyOf, type ShellFamily } from "./gate";
import type { RuleLayer } from "./rules";
import { PermissionStore } from "./store";
import { denialText, ruleDeniedText, type PromptAnswer, type PromptRequest } from "./types";
import { detectShell } from "../tools/shell";

let tmp: string;
let folder: string;
let file: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-gate-"));
  folder = path.join(tmp, "proj");
  file = path.join(tmp, "data", "cli", "permissions.json");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function scripted(...answers: PromptAnswer[]) {
  const asked: PromptRequest[] = [];
  const prompt = async (req: PromptRequest): Promise<PromptAnswer> => {
    asked.push(req);
    const a = answers.shift();
    if (!a) throw new Error(`unexpected prompt: ${req.title}`);
    return a;
  };
  return { asked, prompt };
}

async function makeGate(...answers: PromptAnswer[]) {
  const store = new PermissionStore(file);
  await store.load();
  const s = scripted(...answers);
  return { gate: new Gate(folder, store, s.prompt), store, asked: s.asked };
}

const values = (r: PromptRequest) => r.options.map((o) => o.value);

describe("Gate", () => {
  it("session edit approval skips later edit prompts", async () => {
    const { gate, asked } = await makeGate({ option: "session" });
    const a = path.join(folder, "a.ts");
    expect(await gate.askEdit(a, "--- diff a")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "b.ts"), "--- diff b")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "edit", detail: "--- diff a" });
    expect(values(asked[0])).toEqual(["once", "session", "deny"]);
  });

  it("resetSession forgets session edit and MCP approvals but keeps saved shell rules", async () => {
    const { gate, asked } = await makeGate(
      { option: "session" },
      { option: "session" },
      { option: "always" },
      { option: "once" },
      { option: "once" },
    );
    const a = path.join(folder, "a.ts");
    await gate.askEdit(a, "d");
    await gate.askMcp("mcp__srv__x", {});
    await gate.askShell("npm test");
    expect(asked).toHaveLength(3);
    gate.resetSession();
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(3);
    await gate.askEdit(a, "d");
    await gate.askMcp("mcp__srv__x", {});
    expect(asked.map((r) => r.kind)).toEqual(["edit", "mcp", "shell", "edit", "mcp"]);
  });

  it("a folder opened through a junction: an edit at the real path is inside it", async () => {
    const real = path.join(tmp, "real");
    await fs.mkdir(path.join(real, "src"), { recursive: true });
    const link = path.join(tmp, "link");
    await fs.symlink(real, link, "junction");
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted({ option: "session" });
    const gate = new Gate(link, store, s.prompt);
    // Tools pass real paths (paths.resolvePath follows the junction).
    const abs = path.join(await fs.realpath(real), "src", "a.ts");
    expect(await gate.askEdit(abs, "d")).toEqual({ kind: "allow" });
    expect(s.asked[0].title).toBe(`Edit ${path.join("src", "a.ts")}`);
    expect(values(s.asked[0])).toEqual(["once", "session", "deny"]);
    // ...and the session approval covers it from then on.
    expect(await gate.askEdit(path.join(await fs.realpath(real), "b.ts"), "d")).toEqual({ kind: "allow" });
    expect(s.asked).toHaveLength(1);
  });

  it("edit prompt names a file in the folder relative to it, one outside in full", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "once" });
    await gate.askEdit(path.join(folder, "src", "a.ts"), "d");
    const outside = path.join(tmp, "elsewhere.ts");
    await gate.askEdit(outside, "d");
    expect(asked.map((r) => r.title)).toEqual([`Edit ${path.join("src", "a.ts")}`, `Edit ${outside}`]);
  });

  it("allow once edit asks again next time", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "deny" });
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(2);
  });

  it("session edit approval does not cover files outside the folder", async () => {
    const { gate, asked } = await makeGate({ option: "session" }, { option: "once" });
    await gate.askEdit(path.join(folder, "a.ts"), "d");
    expect(await gate.askEdit(path.join(tmp, "elsewhere.ts"), "d")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("always shell rule is stored and reused", async () => {
    const { gate, asked } = await makeGate({ option: "always" });
    expect(await gate.askShell("git status && npm test -- --watch=false")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "shell", detail: "git status && npm test -- --watch=false" });
    expect(values(asked[0])).toEqual(["once", "always", "deny"]);

    // Reused in this session without asking...
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);

    // ...and by a fresh gate over the persisted file.
    const fresh = new PermissionStore(file);
    await fresh.load();
    expect(fresh.rules(folder)).toEqual(["git status", "npm test"]);
    const s = scripted();
    const g2 = new Gate(folder, fresh, s.prompt);
    expect(await g2.askShell("git status")).toEqual({ kind: "allow" });
    expect(s.asked).toHaveLength(0);
  });

  it("approvals are saved for the project folder, so a subfolder shares them; older start-folder saves still count", async () => {
    const store = new PermissionStore(file);
    await store.load();
    const sub = path.join(folder, "packages", "web");
    const s = scripted({ option: "always" }, { option: "always" });
    const inSub = new Gate(sub, store, s.prompt, { projectFolder: folder });
    await inSub.askShell("npm test");
    await inSub.askMcp("mcp__srv__x", {});
    expect(store.rules(folder)).toEqual(["npm test"]);
    expect(store.mcpRules(folder)).toEqual(["mcp__srv__x"]);
    expect(store.rules(sub)).toEqual([]);
    // At the project's top, the same approvals apply.
    const top = new Gate(folder, store, scripted().prompt, { projectFolder: folder });
    expect(await top.askShell("npm test")).toEqual({ kind: "allow" });
    expect(await top.askMcp("mcp__srv__x", {})).toEqual({ kind: "allow" });
    // A rule saved earlier for the subfolder itself still applies there, is listed, and can be removed.
    await store.addRules(sub, ["npm run lint"]);
    expect(await inSub.askShell("npm run lint")).toEqual({ kind: "allow" });
    const listed = inSub.listRules().filter((r) => r.saved && r.tool === "shell").map((r) => r.pattern);
    expect(listed.sort()).toEqual(["npm run lint", "npm test"]);
    await inSub.removeStoredRule({ tool: "shell", pattern: "npm run lint", effect: "allow", source: SAVED_SOURCE, saved: true });
    expect(store.rules(sub)).toEqual([]);
    expect(s.asked[0].options.find((o) => o.value === "always")?.label).toBe("Always allow `npm test` in this project");
  });

  it("always is not offered for a command that cannot be split, and once does not persist", async () => {
    const { gate, asked, store } = await makeGate({ option: "once" }, { option: "once" });
    expect(await gate.askShell("npm test > out.txt")).toEqual({ kind: "allow" });
    expect(values(asked[0])).toEqual(["once", "deny"]);
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
    expect(store.rules(folder)).toEqual([]);
  });

  it("always is not offered for a one-word rule that would allow a whole runtime", async () => {
    const { gate, asked, store } = await makeGate({ option: "once" }, { option: "once" }, { option: "always" });
    await gate.askShell("node x.js");
    expect(values(asked[0])).toEqual(["once", "deny"]);
    await gate.askShell("git status && node x.js");
    expect(values(asked[1])).toEqual(["once", "deny"]);
    await gate.askShell("npm test");
    expect(values(asked[2])).toEqual(["once", "always", "deny"]);
    expect(store.rules(folder)).toEqual(["npm test"]);
  });

  it("an answer that was not offered is a denial", async () => {
    const { gate } = await makeGate({ option: "always" });
    expect(await gate.askShell("npm test > out.txt")).toEqual({ kind: "deny" });
  });

  it("outside always prompts", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "once" }, { option: "deny" });
    const p = path.join(tmp, "elsewhere", "x.txt");
    expect(await gate.askOutside("read", p)).toEqual({ kind: "allow" });
    expect(await gate.askOutside("read", p)).toEqual({ kind: "allow" });
    expect(await gate.askOutside("edit", p)).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(3);
    expect(asked[0]).toMatchObject({ kind: "outside" });
    expect(asked[0].detail).toContain(p);
    expect(values(asked[0])).toEqual(["once", "deny"]);
  });

  it("mcp session approval covers that tool only", async () => {
    const { gate, asked } = await makeGate({ option: "session" }, { option: "once" });
    expect(await gate.askMcp("github.search", { q: "x" })).toEqual({ kind: "allow" });
    expect(await gate.askMcp("github.search", { q: "y" })).toEqual({ kind: "allow" });
    expect(await gate.askMcp("github.delete", {})).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
    expect(values(asked[0])).toEqual(["once", "session", "always", "deny"]);
    expect(asked[0].options.find((o) => o.value === "always")?.label).toBe("Always allow this tool in this project");
    expect(asked[0].detail).toContain('"q": "x"');
  });

  it("prompts are serialised", async () => {
    const asked: PromptRequest[] = [];
    const resolvers: Array<(a: PromptAnswer) => void> = [];
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, (req) => {
      asked.push(req);
      return new Promise((r) => resolvers.push(r));
    });

    const first = gate.askEdit(path.join(folder, "a.ts"), "d");
    const second = gate.askShell("npm test");
    const third = gate.askEdit(path.join(folder, "b.ts"), "d");
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.map((r) => r.kind)).toEqual(["edit"]);

    resolvers[0]({ option: "session" });
    expect(await first).toEqual({ kind: "allow" });
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.map((r) => r.kind)).toEqual(["edit", "shell"]);

    resolvers[1]({ option: "deny" });
    expect(await second).toEqual({ kind: "deny" });
    // The third ask was queued behind the first, whose answer now covers it.
    expect(await third).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("a prompt that fails does not block later prompts", async () => {
    let n = 0;
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, async () => {
      if (n++ === 0) throw new Error("ui gone");
      return { option: "once" };
    });
    await expect(gate.askShell("npm test")).rejects.toThrow("ui gone");
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
  });

  it("cancelPending denies the open prompt and the queued asks, then prompts normally again", async () => {
    const asked: PromptRequest[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, (req, signal) => {
      asked.push(req);
      signals.push(signal);
      // The first prompt is never answered; later ones are.
      return asked.length > 1 ? Promise.resolve({ option: "once" }) : new Promise<PromptAnswer>(() => {});
    });
    const first = gate.askEdit(path.join(folder, "a.ts"), "d");
    const second = gate.askMcp("mcp__s__t", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toHaveLength(1);

    gate.cancelPending();
    expect(signals[0]?.aborted).toBe(true);
    expect(await first).toEqual({ kind: "deny" });
    expect(await second).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(1); // the queued ask was never shown

    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked.map((r) => r.kind)).toEqual(["edit", "shell"]);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("deny reason reaches the model text", async () => {
    const { gate } = await makeGate({ option: "deny", reason: "  use pnpm instead  " }, { option: "deny", reason: "  " });
    const d = await gate.askShell("npm install");
    expect(d).toEqual({ kind: "deny", reason: "use pnpm instead" });
    expect(denialText(d as { reason?: string })).toBe("The user declined this action. Reason: use pnpm instead");
    const e = await gate.askEdit(path.join(folder, "a.ts"), "d");
    expect(e).toEqual({ kind: "deny" });
    expect(denialText(e as { reason?: string })).toBe("The user declined this action.");
  });
});

describe("shellFamilyOf", () => {
  it("names PowerShell, cmd and other shells", () => {
    expect(shellFamilyOf("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("powershell");
    expect(shellFamilyOf("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE")).toBe("powershell");
    expect(shellFamilyOf("pwsh")).toBe("powershell");
    expect(shellFamilyOf("C:\\Windows\\System32\\cmd.exe")).toBe("cmd");
    expect(shellFamilyOf("cmd")).toBe("cmd");
    expect(shellFamilyOf("cmd.exe")).toBe("cmd");
    expect(shellFamilyOf("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("other");
  });

  it("only an exact file name counts: look-alikes are other shells", () => {
    expect(shellFamilyOf("notpwsh.exe")).toBe("other");
    expect(shellFamilyOf("C:\\tools\\pwsh-wrapper.exe")).toBe("other");
    expect(shellFamilyOf("C:\\tools\\mypowershell.exe")).toBe("other");
    expect(shellFamilyOf("C:\\pwsh\\bash.exe")).toBe("other");
    expect(shellFamilyOf("xcmd.exe")).toBe("other");
  });

  it("a look-alike shell gets no allow rules", async () => {
    const shell = await detectShell("C:\\tools\\notpwsh.exe", { PATH: "" });
    expect(shell.family).toBe("other");
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted({ option: "deny" });
    const gate = new Gate(folder, store, s.prompt, {
      layers: [{ source: "g", trusted: true, rules: { shell: { "git status": "allow" } } }],
      shellFamily: shell.family,
    });
    expect((await gate.askShell("git status")).kind).toBe("deny");
    expect(s.asked).toHaveLength(1);
  });
});

describe("Gate with settings rules", () => {
  const G = "C:/Users/me/AppData/Roaming/com.zeechat.app/zeechat-terminal-settings.json";
  const P = "C:/proj/zeechat-terminal-settings.json";

  async function ruleGate(layers: RuleLayer[], opts: { shellFamily?: ShellFamily } = {}, ...answers: PromptAnswer[]) {
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted(...answers);
    return { gate: new Gate(folder, store, s.prompt, { layers, ...opts }), store, asked: s.asked };
  }

  it("deny anywhere wins over allow elsewhere; deny text names rule and file", async () => {
    const { gate, asked } = await ruleGate([
      { source: G, trusted: true, rules: { shell: { "Remove-Item*": "deny" } } },
      { source: P, trusted: true, rules: { shell: { "Remove-Item*": "allow" } } },
    ]);
    const d = await gate.askShell("Remove-Item -Recurse x");
    expect(d.kind).toBe("deny");
    expect(denialText(d as { reason?: string })).toBe(`This action is not allowed by the user's settings (rule "Remove-Item*" in ${G}).`);
    expect(ruleDeniedText("Remove-Item*", G)).toBe(`This action is not allowed by the user's settings (rule "Remove-Item*" in ${G}).`);
    expect(asked).toHaveLength(0);
  });

  it("deny rules beat a stored always-allow rule", async () => {
    const { gate, store, asked } = await ruleGate([{ source: G, trusted: true, rules: { shell: { "npm publish*": "deny" } } }]);
    await store.addRules(folder, ["npm publish"]);
    expect((await gate.askShell("npm publish")).kind).toBe("deny");
    expect(asked).toHaveLength(0);
  });

  it("ask beats stored always-allow and session approval", async () => {
    const { gate, store, asked } = await ruleGate(
      [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" }, edit: { "*.md": "ask" }, mcp: { "mcp__gh__*": "ask" } } }],
      {},
      { option: "once" },
      { option: "session" },
      { option: "once" },
      { option: "session" },
      { option: "once" },
    );
    await store.addRules(folder, ["git push"]);
    await store.addMcpRule(folder, "mcp__gh__x");
    expect(await gate.askShell("git push")).toEqual({ kind: "allow" });
    expect(values(asked[0])).toEqual(["once", "deny"]);
    // Allow all edits this session, then an ask-rule file still prompts.
    await gate.askEdit(path.join(folder, "a.ts"), "d");
    expect(await gate.askEdit(path.join(folder, "README.md"), "d")).toEqual({ kind: "allow" });
    expect(values(asked[2])).toEqual(["once", "deny"]);
    // MCP: stored always-allow and a session approval are both ignored for an ask rule.
    await gate.askMcp("mcp__gh__x", {});
    expect(await gate.askMcp("mcp__gh__x", {})).toEqual({ kind: "allow" });
    expect(asked.map((r) => r.kind)).toEqual(["shell", "edit", "edit", "mcp", "mcp"]);
  });

  it("project allow ignored when untrusted", async () => {
    const { gate, asked } = await ruleGate([{ source: P, trusted: false, rules: { shell: { "npm test*": "allow" }, edit: { "src/**": "allow" } } }], {}, { option: "once" }, { option: "once" });
    await gate.askShell("npm test");
    await gate.askEdit(path.join(folder, "src", "a.ts"), "d");
    expect(asked).toHaveLength(2);
  });

  it("trusted allow rules skip the prompt; shell allow needs every part", async () => {
    const { gate, store, asked } = await ruleGate(
      [{ source: G, trusted: true, rules: { shell: { "npm test*": "allow" }, edit: { "src/**": "allow" } } }],
      {},
      { option: "once" },
      { option: "once" },
    );
    expect(await gate.askShell("npm test -- --run")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "src", "a", "b.ts"), "d")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
    // A settings rule and a stored rule can cover different parts.
    await store.addRules(folder, ["git status"]);
    expect(await gate.askShell("git status && npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
    await gate.askShell("npm test && git push");
    await gate.askEdit(path.join(folder, "lib", "x.ts"), "d");
    expect(asked).toHaveLength(2);
  });

  it("round-1 compound/disguised commands still ask with an allow \"npm test*\"", async () => {
    const cmds = ["npm test; Remove-Item -Recurse x", "git status | Out-File a.txt", "npm test $(rm x)", "npm test `rm x`", "npm test > out.txt"];
    const { gate, asked } = await ruleGate(
      [{ source: G, trusted: true, rules: { shell: { "npm test*": "allow", "git status*": "allow" } } }],
      {},
      ...cmds.map(() => ({ option: "once" as const })),
    );
    for (const c of cmds) await gate.askShell(c);
    expect(asked.map((r) => r.detail)).toEqual(cmds);
  });

  it("shell allow refused for non-PowerShell; no always option; deny still applies", async () => {
    const { gate, store, asked } = await ruleGate(
      [{ source: G, trusted: true, rules: { shell: { "npm test*": "allow", "del *": "deny" } } }],
      { shellFamily: "cmd" },
      { option: "once" },
      { option: "once" },
    );
    await store.addRules(folder, ["npm test"]);
    await gate.askShell("npm test");
    expect(values(asked[0])).toEqual(["once", "deny"]);
    await gate.askShell("git status");
    expect(values(asked[1])).toEqual(["once", "deny"]);
    expect((await gate.askShell("del x")).kind).toBe("deny");
    expect(asked).toHaveLength(2);
  });

  it("write falls back to edit rules", async () => {
    const { gate, asked } = await ruleGate([{ source: G, trusted: true, rules: { edit: { "src/**": "allow", "*.lock": "deny" } } }]);
    expect(await gate.askEdit(path.join(folder, "src", "n.ts"), "d", "write")).toEqual({ kind: "allow" });
    expect((await gate.askEdit(path.join(folder, "yarn.lock"), "d", "write")).kind).toBe("deny");
    expect(asked).toHaveLength(0);
  });

  it("outside paths: allowed only by an absolute rule naming them", async () => {
    const notes = path.join(tmp, "notes");
    const pattern = notes.split(path.sep).join("/") + "/**";
    const { gate, asked } = await ruleGate([{ source: G, trusted: true, rules: { read: { [pattern]: "allow", "**": "allow" } } }], {}, { option: "once" });
    expect(await gate.askOutside("read", path.join(notes, "a.md"))).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
    await gate.askOutside("read", path.join(tmp, "other.md"));
    expect(asked).toHaveLength(1);
  });

  it("read deny and ask rules apply inside the folder", async () => {
    const { gate, asked } = await ruleGate([{ source: G, trusted: true, rules: { read: { ".env": "deny", "secrets/**": "ask" } } }], {}, { option: "deny" });
    expect((await gate.askRead("read", path.join(folder, ".env"))).kind).toBe("deny");
    expect(await gate.askRead("read", path.join(folder, "src", "a.ts"))).toEqual({ kind: "allow" });
    expect((await gate.askRead("read", path.join(folder, "secrets", "k.txt"))).kind).toBe("deny");
    expect(asked).toHaveLength(1);
    expect(asked[0].kind).toBe("tool");
  });

  it('bare "fetch_url": "ask" prompts every time; default is allow', async () => {
    const { gate, asked } = await ruleGate([{ source: G, trusted: true, rules: { fetch_url: "ask" } }], {}, { option: "once" }, { option: "deny" });
    expect(await gate.askTool("fetch_url", "https://example.com")).toEqual({ kind: "allow" });
    expect(await gate.askTool("fetch_url", "https://example.com")).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ kind: "tool", detail: "https://example.com" });
    expect(values(asked[0])).toEqual(["once", "deny"]);
    expect(await gate.askTool("web_search", "zeechat")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("mcp always-allow stored and reused", async () => {
    const { gate, store, asked } = await ruleGate([], {}, { option: "always" });
    expect(await gate.askMcp("mcp__gh__search", {})).toEqual({ kind: "allow" });
    expect(await gate.askMcp("mcp__gh__search", {})).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    expect(store.mcpRules(folder)).toEqual(["mcp__gh__search"]);
    gate.resetSession();
    const fresh = new PermissionStore(file);
    await fresh.load();
    expect(fresh.mcpRules(folder)).toEqual(["mcp__gh__search"]);
    const s = scripted();
    const g2 = new Gate(folder, fresh, s.prompt);
    expect(await g2.askMcp("mcp__gh__search", {})).toEqual({ kind: "allow" });
    expect(s.asked).toHaveLength(0);
  });

  it("listRules shows settings and saved rules; removeStoredRule removes a saved one", async () => {
    const { gate, store } = await ruleGate([
      { source: G, trusted: true, rules: { shell: { "npm test*": "allow" }, fetch_url: "ask" } },
      { source: P, trusted: false, rules: { shell: { "rm *": "allow", "git push*": "deny" } } },
    ]);
    await store.addRules(folder, ["git status"]);
    await store.addMcpRule(folder, "mcp__gh__x");
    const rules = gate.listRules();
    expect(rules).toEqual([
      { tool: "shell", pattern: "npm test*", effect: "allow", source: G, saved: false },
      { tool: "fetch_url", pattern: "fetch_url", effect: "ask", source: G, saved: false },
      { tool: "shell", pattern: "git push*", effect: "deny", source: P, saved: false },
      { tool: "shell", pattern: "git status", effect: "allow", source: SAVED_SOURCE, saved: true },
      { tool: "mcp", pattern: "mcp__gh__x", effect: "allow", source: SAVED_SOURCE, saved: true },
    ]);
    await gate.removeStoredRule(rules[3]);
    await gate.removeStoredRule(rules[4]);
    await gate.removeStoredRule(rules[0]); // a settings-file rule: nothing to remove
    expect(store.rules(folder)).toEqual([]);
    expect(store.mcpRules(folder)).toEqual([]);
    expect(gate.listRules()).toHaveLength(3);
  });

  it("setLayers replaces the settings rules at once (/config reload)", async () => {
    const { gate } = await ruleGate([{ source: G, trusted: true, rules: { shell: { "git push*": "deny" } } }]);
    expect(gate.listRules().map((r) => r.pattern)).toEqual(["git push*"]);
    gate.setLayers([{ source: G, trusted: true, rules: { fetch_url: "deny" } }]);
    expect(gate.listRules().map((r) => [r.tool, r.effect])).toEqual([["fetch_url", "deny"]]);
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("deny");
  });
});

describe("Gate agent layer", () => {
  const G = "C:/Users/me/AppData/Roaming/com.zeechat.app/zeechat-terminal-settings.json";
  const A = 'agent "reviewer" (C:/proj/.zeechat/agents/reviewer.md)';

  async function ruleGate(layers: RuleLayer[], opts: { shellFamily?: ShellFamily } = {}, ...answers: PromptAnswer[]) {
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted(...answers);
    return { gate: new Gate(folder, store, s.prompt, { layers, ...opts }), store, asked: s.asked };
  }

  it("an agent deny beats a global allow, and goes away when the layer is cleared", async () => {
    const { gate, asked } = await ruleGate([{ source: G, trusted: true, rules: { shell: { "npm test*": "allow" } } }], {}, { option: "once" });
    gate.setAgentLayer({ source: A, trusted: true, rules: { shell: { "npm*": "deny" } } });
    const d = await gate.askShell("npm test");
    expect(d.kind).toBe("deny");
    expect(denialText(d as { text?: string })).toBe(ruleDeniedText("npm*", A));
    expect(gate.wouldAllowShell("npm test")).toBe(false);
    gate.setAgentLayer(undefined);
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
  });

  it("a global deny beats an agent allow", async () => {
    const { gate } = await ruleGate([{ source: G, trusted: true, rules: { edit: { "secrets/**": "deny" } } }]);
    gate.setAgentLayer({ source: A, trusted: true, rules: { edit: "allow" } });
    expect((await gate.askEdit(path.join(folder, "secrets", "k.txt"), "d")).kind).toBe("deny");
    expect(await gate.askEdit(path.join(folder, "src", "a.ts"), "d")).toEqual({ kind: "allow" });
  });

  it("an untrusted agent's allow never counts; its deny and ask do", async () => {
    const { gate, asked } = await ruleGate([], {}, { option: "deny" });
    gate.setAgentLayer({ source: A, trusted: false, rules: { shell: { "git status*": "allow", "git push*": "deny" } } });
    expect(gate.wouldAllowShell("git status")).toBe(false);
    expect((await gate.askShell("git status")).kind).toBe("deny");
    expect(asked).toHaveLength(1);
    expect((await gate.askShell("git push")).kind).toBe("deny");
    expect(asked).toHaveLength(1);
  });

  it("listRules shows the agent's rules with their source (no allow from an untrusted agent)", async () => {
    const { gate } = await ruleGate([{ source: G, trusted: true, rules: { shell: { "npm test*": "allow" } } }]);
    gate.setAgentLayer({ source: A, trusted: false, rules: { shell: { "rm *": "allow", "git push*": "deny" } } });
    expect(gate.listRules()).toEqual([
      { tool: "shell", pattern: "npm test*", effect: "allow", source: G, saved: false },
      { tool: "shell", pattern: "git push*", effect: "deny", source: A, saved: false },
    ]);
  });

  it("setLayers keeps the agent layer", async () => {
    const { gate } = await ruleGate([]);
    gate.setAgentLayer({ source: A, trusted: true, rules: { fetch_url: "deny" } });
    gate.setLayers([{ source: G, trusted: true, rules: {} }]);
    expect((await gate.askTool("fetch_url", "https://x")).kind).toBe("deny");
  });
});

describe("Gate.wouldAllowShell", () => {
  const G = "C:/Users/me/AppData/Roaming/com.zeechat.app/zeechat-terminal-settings.json";

  async function ruleGate(layers: RuleLayer[], opts: { shellFamily?: ShellFamily } = {}) {
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted();
    return { gate: new Gate(folder, store, s.prompt, { layers, ...opts }), store, asked: s.asked };
  }

  it("true only when every part is allowed by a settings rule or a saved approval; never prompts", async () => {
    const { gate, store, asked } = await ruleGate([{ source: G, trusted: true, rules: { shell: { "git status*": "allow" } } }]);
    expect(gate.wouldAllowShell("git status")).toBe(true);
    expect(gate.wouldAllowShell("git status -s")).toBe(true);
    expect(gate.wouldAllowShell("git log")).toBe(false);
    expect(gate.wouldAllowShell("git status; git log")).toBe(false);
    await store.addRules(folder, ["git log"]);
    expect(gate.wouldAllowShell("git status; git log")).toBe(true);
    expect(asked).toHaveLength(0);
  });

  it("a git command writing a file always asks, despite an allow rule or a saved approval", async () => {
    const store = new PermissionStore(file);
    await store.load();
    await store.addRules(folder, ["git log"]);
    const s = scripted({ option: "deny" }, { option: "deny" });
    const gate = new Gate(folder, store, s.prompt, { layers: [{ source: G, trusted: true, rules: { shell: { "git diff*": "allow" } } }] });
    expect(gate.wouldAllowShell('git diff "--output=src/main.ts"')).toBe(false);
    expect(gate.wouldAllowShell("git log '--output=x' -1")).toBe(false);
    expect((await gate.askShell('git diff "--output=src/main.ts"')).kind).toBe("deny");
    expect((await gate.askShell("git log '--output=x' -1")).kind).toBe("deny");
    expect(s.asked).toHaveLength(2);
    expect(await gate.askShell("git diff HEAD; git log -1")).toEqual({ kind: "allow" });
    // U+0085 splits words in PowerShell only: such a command is never allowed without asking
    expect(gate.wouldAllowShell("git diff HEAD\u0085--output=x")).toBe(false);
    expect(gate.wouldAllowShell("git log -1\u0085--output=x")).toBe(false);
  });

  it("false for an unsplittable command, an ask or deny rule, and a shell other than PowerShell", async () => {
    const layers: RuleLayer[] = [{ source: G, trusted: true, rules: { shell: { "git status*": "allow", "git diff*": "ask", "git log*": "allow" } } }];
    const { gate } = await ruleGate([...layers, { source: "x", trusted: true, rules: { shell: { "git log --all*": "deny" } } }]);
    expect(gate.wouldAllowShell("git status > out.txt")).toBe(false);
    expect(gate.wouldAllowShell("git status $(rm x)")).toBe(false);
    expect(gate.wouldAllowShell("")).toBe(false);
    expect(gate.wouldAllowShell("git diff")).toBe(false);
    expect(gate.wouldAllowShell("git log --all")).toBe(false);
    const cmd = await ruleGate(layers, { shellFamily: "cmd" });
    expect(cmd.gate.wouldAllowShell("git status")).toBe(false);
  });
});

describe("Gate edit prompts name the file", () => {
  it("passes the path so the prompt can colour the code", async () => {
    const { gate, asked } = await makeGate({ option: "once" });
    const a = path.join(folder, "a.py");
    await gate.askEdit(a, "d");
    expect(asked[0].path).toBe(a);
  });
});

describe("Gate in a trusted folder: always allow on every prompt, auto-approve", () => {
  const G = "C:/Users/me/AppData/Roaming/com.zeechat.app/zeechat-terminal-settings.json";
  const EXACT = "Always allow this exact command in this project";

  async function trustedGate(opts: { trusted?: boolean; layers?: RuleLayer[]; shellFamily?: ShellFamily }, ...answers: PromptAnswer[]) {
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted(...answers);
    const gate = new Gate(folder, store, s.prompt, { trusted: opts.trusted ?? true, layers: opts.layers ?? [], ...(opts.shellFamily ? { shellFamily: opts.shellFamily } : {}) });
    return { gate, store, asked: s.asked };
  }
  const label = (r: PromptRequest, v: string) => r.options.find((o) => o.value === v)?.label;

  it("edits: always allow is offered inside, saved, and reused (next session too); outside still asks without it", async () => {
    const { gate, store, asked } = await trustedGate({}, { option: "always" }, { option: "once" });
    expect(gate.isTrustedFolder).toBe(true);
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "allow" });
    expect(values(asked[0])).toEqual(["once", "session", "always", "deny"]);
    expect(label(asked[0], "always")).toBe("Always allow edits in this project");
    expect(store.edits(folder)).toBe(true);
    gate.resetSession();
    expect(await gate.askEdit(path.join(folder, "src", "b.ts"), "d", "write")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    // Saved: a fresh gate (a restart) reuses it.
    const fresh = new PermissionStore(file);
    await fresh.load();
    const again = new Gate(folder, fresh, scripted().prompt, { trusted: true });
    expect(await again.askEdit(path.join(folder, "c.ts"), "d")).toEqual({ kind: "allow" });
    // Outside the folder: asks, and offers no always.
    expect(await gate.askEdit(path.join(tmp, "elsewhere.ts"), "d")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
    expect(values(asked[1])).toEqual(["once", "deny"]);
  });

  it("an unsplittable command offers exact always, reused only for the identical text", async () => {
    const cmd = "Get-ChildItem | ForEach-Object { $_.Name }";
    const { gate, store, asked } = await trustedGate({}, { option: "always" }, { option: "once" }, { option: "once" });
    expect(await gate.askShell(cmd)).toEqual({ kind: "allow" });
    expect(values(asked[0])).toEqual(["once", "always", "deny"]);
    expect(label(asked[0], "always")).toBe(EXACT);
    expect(store.exactRules(folder, "powershell")).toEqual([cmd]);
    expect(store.rules(folder)).toEqual([]);
    // The same text, with spaces around and doubled, runs without asking.
    expect(await gate.askShell(`  Get-ChildItem  |  ForEach-Object { $_.Name }  `)).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    // A different argument or case asks again.
    await gate.askShell("Get-ChildItem | ForEach-Object { $_.FullName }");
    await gate.askShell("get-childitem | ForEach-Object { $_.Name }");
    expect(asked).toHaveLength(3);
    // A line break in place of a space is a different command.
    const two = await trustedGate({}, { option: "always" }, { option: "deny" });
    await two.gate.askShell("echo hi Remove-Item x");
    expect((await two.gate.askShell("echo hi\nRemove-Item x")).kind).toBe("deny");
    expect(two.asked).toHaveLength(2);
  });

  it("a runtime command (python metaedit.py --fix) offers exact always; code-flag and git --output commands too", async () => {
    const { gate, store, asked } = await trustedGate({}, { option: "always" }, { option: "once" }, { option: "once" }, { option: "once" });
    await gate.askShell("python metaedit.py --fix");
    expect(values(asked[0])).toEqual(["once", "always", "deny"]);
    expect(label(asked[0], "always")).toBe(EXACT);
    expect(store.exactRules(folder, "powershell")).toEqual(["python metaedit.py --fix"]);
    expect(await gate.askShell("python metaedit.py --fix")).toEqual({ kind: "allow" });
    await gate.askShell("python metaedit.py --fix --all");
    await gate.askShell('python -c "print(1)"');
    await gate.askShell("git diff --output=x");
    expect(asked.slice(1).map((r) => label(r, "always"))).toEqual([EXACT, EXACT, EXACT]);
    expect(store.rules(folder)).toEqual([]);
  });

  it("a splittable command keeps its first-words rule offer", async () => {
    const { gate, store, asked } = await trustedGate({}, { option: "always" });
    await gate.askShell("npm test");
    expect(label(asked[0], "always")).toBe("Always allow `npm test` in this project");
    expect(store.rules(folder)).toEqual(["npm test"]);
    expect(store.exactRules(folder, "powershell")).toEqual([]);
  });

  it("other shells: exact always is offered and honoured", async () => {
    const { gate, asked } = await trustedGate({ shellFamily: "cmd" }, { option: "always" });
    await gate.askShell("dir /b");
    expect(label(asked[0], "always")).toBe(EXACT);
    expect(await gate.askShell("dir /b")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
  });

  it("an exact approval holds only for the shell family it was given in", async () => {
    const underCmd = await trustedGate({ shellFamily: "cmd" }, { option: "always" });
    await underCmd.gate.askShell("echo $(Remove-Item x)");
    expect(underCmd.store.exactRules(folder, "cmd")).toEqual(["echo $(Remove-Item x)"]);
    // The same text under PowerShell runs the sub-expression: it asks.
    const ps = await trustedGate({ shellFamily: "powershell" }, { option: "always" }, { option: "deny" });
    expect((await ps.gate.askShell("echo $(Remove-Item x)")).kind).toBe("allow");
    expect(ps.asked).toHaveLength(1);
    expect(ps.store.exactRules(folder, "powershell")).toEqual(["echo $(Remove-Item x)"]);
    // And the other way round: a PowerShell approval doesn't hold under "other".
    const other = await trustedGate({ shellFamily: "other" }, { option: "deny" });
    await other.store.load();
    expect(other.store.exactRules(folder, "powershell")).toEqual(["echo $(Remove-Item x)"]);
    expect((await other.gate.askShell("echo $(Remove-Item x)")).kind).toBe("deny");
    expect(other.asked).toHaveLength(1);
    // /permissions names the family of each.
    expect(ps.gate.listRules().filter((r) => r.saved).map((r) => r.tool)).toEqual(["exact (powershell)", "exact (cmd)"]);
  });

  it("an ask rule removes every always option and beats saved edits and exact approvals", async () => {
    const layers: RuleLayer[] = [{ source: G, trusted: true, rules: { edit: { "secret/**": "ask" }, shell: { "python*": "ask" } } }];
    const { gate, store, asked } = await trustedGate({ layers }, { option: "once" }, { option: "once" });
    await store.setEdits(folder, true);
    await store.addExact(folder, "powershell", "python metaedit.py --fix");
    await gate.askEdit(path.join(folder, "secret", "k.txt"), "d");
    await gate.askShell("python metaedit.py --fix");
    expect(asked.map(values)).toEqual([
      ["once", "deny"],
      ["once", "deny"],
    ]);
    // Outside the ask rule the saved edits approval applies.
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("a deny rule beats saved exact and edits approvals", async () => {
    const layers: RuleLayer[] = [{ source: G, trusted: true, rules: { edit: { "*.lock": "deny" }, shell: { "python*": "deny" } } }];
    const { gate, store, asked } = await trustedGate({ layers });
    await store.setEdits(folder, true);
    await store.addExact(folder, "powershell", "python metaedit.py --fix");
    expect((await gate.askEdit(path.join(folder, "x.lock"), "d")).kind).toBe("deny");
    expect((await gate.askShell("python metaedit.py --fix")).kind).toBe("deny");
    expect(asked).toHaveLength(0);
  });

  it("an untrusted folder: no new options, and saved edits, exact and auto approvals don't apply", async () => {
    const { gate, store, asked } = await trustedGate({ trusted: false }, { option: "once" }, { option: "once" }, { option: "once" }, { option: "once" });
    expect(gate.isTrustedFolder).toBe(false);
    await store.setEdits(folder, true);
    await store.setAuto(folder, true);
    await store.addExact(folder, "powershell", "python metaedit.py --fix");
    expect(gate.autoApprove).toBe(false);
    await gate.askEdit(path.join(folder, "a.ts"), "d");
    await gate.askShell("python metaedit.py --fix");
    await gate.askShell("Get-ChildItem | ForEach-Object { $_ }");
    await gate.askShell("npm test");
    expect(asked.map(values)).toEqual([
      ["once", "session", "deny"],
      ["once", "deny"],
      ["once", "deny"],
      ["once", "always", "deny"],
    ]);
    await expect(gate.setAutoApprove(true)).rejects.toThrow("Auto-approve needs a trusted folder.");
  });

  it("auto-approve allows edits, writes, shell and MCP without asking, but asks for an outside path", async () => {
    const { gate, store, asked } = await trustedGate({}, { option: "once" }, { option: "deny" });
    expect(gate.autoApprove).toBe(false);
    await gate.setAutoApprove(true);
    expect(gate.autoApprove).toBe(true);
    expect(store.auto(folder)).toBe(true);
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "b.ts"), "d", "write")).toEqual({ kind: "allow" });
    expect(await gate.askShell("Remove-Item -Recurse build")).toEqual({ kind: "allow" });
    expect(await gate.askShell("python metaedit.py --fix")).toEqual({ kind: "allow" });
    expect(await gate.askMcp("mcp__gh__x", {})).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
    // Outside the folder: still asks, edits and reads alike.
    expect(await gate.askOutside("read", path.join(tmp, "other.txt"))).toEqual({ kind: "allow" });
    expect((await gate.askEdit(path.join(tmp, "other.txt"), "d")).kind).toBe("deny");
    expect(asked.map((r) => r.kind)).toEqual(["outside", "edit"]);
    // Plan's read-only shell check never counts auto-approve.
    expect(gate.wouldAllowShell("git status")).toBe(false);
    // Saved: a restart keeps it; turning it off removes it.
    const fresh = new PermissionStore(file);
    await fresh.load();
    expect(new Gate(folder, fresh, scripted().prompt, { trusted: true }).autoApprove).toBe(true);
    await gate.setAutoApprove(false);
    expect(gate.autoApprove).toBe(false);
    expect(store.auto(folder)).toBe(false);
  });

  it("auto-approve still obeys deny and ask rules, including an agent's", async () => {
    const layers: RuleLayer[] = [{ source: G, trusted: true, rules: { shell: { "git push*": "deny", "npm publish*": "ask" }, mcp: { "mcp__gh__*": "ask" }, fetch_url: { "https://x.example/*": "ask" } } }];
    const { gate, asked } = await trustedGate({ layers }, { option: "deny" }, { option: "deny" }, { option: "deny" }, { option: "deny" });
    await gate.setAutoApprove(true);
    expect((await gate.askShell("git push")).kind).toBe("deny");
    expect((await gate.askShell("npm publish")).kind).toBe("deny");
    expect((await gate.askMcp("mcp__gh__x", {})).kind).toBe("deny");
    expect((await gate.askTool("fetch_url", "https://x.example/a")).kind).toBe("deny");
    expect(asked.map((r) => r.kind)).toEqual(["shell", "mcp", "tool"]);
    expect(asked.map(values)).toEqual([
      ["once", "deny"],
      ["once", "deny"],
      ["once", "deny"],
    ]);
    gate.setAgentLayer({ source: "agent strict", trusted: true, rules: { edit: { "**": "ask" } } });
    expect((await gate.askEdit(path.join(folder, "a.ts"), "d")).kind).toBe("deny");
    expect(asked).toHaveLength(4);
  });

  it("auto-approve: wrapped forms of a command an ask or deny rule covers still prompt", async () => {
    const wrapped = ["if(1){git push}", "& {git push}", "(git push)", "git.exe push", "iex 'git push'", "C:\\git\\bin\\git.exe push origin"];
    const ask = await trustedGate({ layers: [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" } } }] }, ...wrapped.map(() => ({ option: "deny" as const })));
    await ask.gate.setAutoApprove(true);
    for (const c of wrapped) expect((await ask.gate.askShell(c)).kind).toBe("deny");
    expect(ask.asked.map((r) => r.detail)).toEqual(wrapped);
    // No exact always for a command that hides a rule's text: an approval would get round the rule.
    expect(ask.asked.every((r) => !values(r).includes("always"))).toBe(true);
    // Other commands still run without asking.
    expect(await ask.gate.askShell("npm test")).toEqual({ kind: "allow" });

    const deny = await trustedGate({ layers: [{ source: G, trusted: true, rules: { shell: { "Remove-Item*": "deny" } } }] }, { option: "deny" }, { option: "deny" });
    await deny.gate.setAutoApprove(true);
    expect((await deny.gate.askShell("& {Remove-Item x}")).kind).toBe("deny");
    expect(deny.asked).toHaveLength(1);
    // Any shell rule at all: an unsplittable command asks under auto (an exact approval may still allow it).
    await deny.store.addExact(folder, "powershell", "Get-ChildItem | ForEach-Object { $_.Name }");
    expect(await deny.gate.askShell("Get-ChildItem | ForEach-Object { $_.Name }")).toEqual({ kind: "allow" });
    expect((await deny.gate.askShell("Get-ChildItem | ForEach-Object { $_.FullName }")).kind).toBe("deny");
    expect(deny.asked).toHaveLength(2);
  });

  it("auto-approve: quoted words and git's global options don't get past an ask rule", async () => {
    const forms = ["git 'push'", 'git "push"', "git -C . push", "git -C repo push origin main", "git --no-pager push", "git -c x=y push", "git --git-dir=.git push", "git --git-dir .git push", 'git "-C" . push', "git --work-tree=w push"];
    const { gate, asked } = await trustedGate({ layers: [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" } } }] }, ...forms.map(() => ({ option: "deny" as const })));
    await gate.setAutoApprove(true);
    for (const c of forms) expect((await gate.askShell(c)).kind).toBe("deny");
    expect(asked.map((r) => r.detail)).toEqual(forms);
    expect(asked.every((r) => !values(r).includes("always"))).toBe(true);
    // Other git commands with global options are unaffected.
    expect(await gate.askShell("git -C repo status")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(forms.length);
  });

  it("auto-approve: an unknown git option taking a value can't hide the subcommand", async () => {
    const forms = ["git --attr-source HEAD push", "git --some-future-opt val push", "git -C . --attr-source=HEAD push", "git -C a --x b -c y=z push origin"];
    const layers: RuleLayer[] = [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" } } }];
    const { gate, asked } = await trustedGate({ layers }, ...forms.map(() => ({ option: "deny" as const })));
    await gate.setAutoApprove(true);
    for (const c of forms) expect((await gate.askShell(c)).kind).toBe("deny");
    expect(asked.map(values)).toEqual(forms.map(() => ["once", "deny"]));
    // Not masked: they still run under auto-approve. (Settings allow rules such as "git -C repo
    // status*" are refused for git, so auto or an exact approval is how these run unasked.)
    expect(await gate.askShell("git -C repo status")).toEqual({ kind: "allow" });
    expect(await gate.askShell("git --no-pager log")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(forms.length);
  });

  it("a rule's text in an unsplittable command: every separator counts as a word boundary", async () => {
    const forms = ["& {git push; echo}", "& {git push|echo}", "& {git push,1}", "$x=git push"];
    const { gate, asked } = await trustedGate({ layers: [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" } } }] }, ...forms.map(() => ({ option: "deny" as const })));
    await gate.setAutoApprove(true);
    for (const c of forms) expect((await gate.askShell(c)).kind).toBe("deny");
    expect(asked.map(values)).toEqual(forms.map(() => ["once", "deny"]));
  });

  it("other shells: a rule's command spelled another way gets once or deny only", async () => {
    const forms = ["git.exe push", "'git' push", 'git "push"', "git -C . push", "C:\\git\\bin\\git.exe push origin"];
    const { gate, asked } = await trustedGate({ shellFamily: "cmd", layers: [{ source: G, trusted: true, rules: { shell: { "git push*": "ask" } } }] }, ...forms.map(() => ({ option: "deny" as const })));
    for (const c of forms) await gate.askShell(c);
    expect(asked.map(values)).toEqual(forms.map(() => ["once", "deny"]));
  });

  it("a rule's text is found only as whole words in an unsplittable command", async () => {
    const { gate, asked } = await trustedGate({ layers: [{ source: G, trusted: true, rules: { shell: { "rm *": "deny" } } }] }, { option: "always" }, { option: "deny" });
    // `rm` inside `-Confirm` or `Format-Table` isn't the rm rule's command: exact always is offered.
    await gate.askShell("Get-ChildItem | ForEach-Object { $_.Name } -Confirm");
    expect(values(asked[0])).toEqual(["once", "always", "deny"]);
    await gate.askShell("& { rm x }");
    expect(values(asked[1])).toEqual(["once", "deny"]);
  });

  it("auto-approve: an agent's shell ask rule counts too; other shells ask while any shell rule exists", async () => {
    const { gate, asked } = await trustedGate({ shellFamily: "cmd" }, { option: "deny" });
    await gate.setAutoApprove(true);
    expect(await gate.askShell("dir /b")).toEqual({ kind: "allow" });
    gate.setAgentLayer({ source: "agent strict", trusted: true, rules: { shell: { "del *": "ask" } } });
    expect((await gate.askShell("dir /b")).kind).toBe("deny");
    expect(asked).toHaveLength(1);
  });

  it("auto-approve with no rules at all still allows an unsplittable command", async () => {
    const { gate, asked } = await trustedGate({});
    await gate.setAutoApprove(true);
    expect(await gate.askShell("& {git push}")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(0);
  });

  it("losing trust (a reload to safe settings) switches auto-approve and saved approvals off", async () => {
    const { gate, asked } = await trustedGate({}, { option: "once" });
    await gate.setAutoApprove(true);
    gate.setTrusted(false);
    expect(gate.autoApprove).toBe(false);
    await gate.askShell("Remove-Item x");
    expect(asked).toHaveLength(1);
    gate.setTrusted(true);
    expect(gate.autoApprove).toBe(true);
  });

  it("/permissions lists auto-approve, edits and exact commands, and removes them", async () => {
    const { gate, store } = await trustedGate({});
    await gate.setAutoApprove(true);
    await store.setEdits(folder, true);
    await store.addExact(folder, "powershell", "python metaedit.py --fix");
    const saved = gate.listRules().filter((r) => r.saved);
    expect(saved.map((r) => [r.tool, r.pattern])).toEqual([
      ["auto", "auto-approve (saved)"],
      ["edits", "all edits inside the project folder"],
      ["exact (powershell)", "python metaedit.py --fix"],
    ]);
    for (const r of saved) await gate.removeStoredRule(r);
    expect(gate.listRules().filter((r) => r.saved)).toEqual([]);
    expect(gate.autoApprove).toBe(false);
    expect(store.edits(folder)).toBe(false);
    expect(store.exactRules(folder, "powershell")).toEqual([]);
  });

  it("approvals saved under the project folder apply in a subfolder start", async () => {
    const sub = path.join(folder, "pkg");
    const store = new PermissionStore(file);
    await store.load();
    await store.setAuto(folder, true);
    const gate = new Gate(sub, store, scripted().prompt, { trusted: true, projectFolder: folder });
    expect(gate.autoApprove).toBe(true);
    await gate.setAutoApprove(false);
    expect(store.auto(folder)).toBe(false);
  });
});
