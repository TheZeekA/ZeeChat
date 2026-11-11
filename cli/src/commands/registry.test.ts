import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ZSettings } from "../settings/schema";
import { BUILTIN_NAMES, builtinCommands, findCommand, helpText, loadCommands, parseCommandLine, resolveModel, type CommandCtx } from "./registry";

let tmp: string;
let folder: string;
let dataDir: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-commands-")));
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

const projectDir = () => path.join(folder, ".zeechat", "commands");
const globalDir = () => path.join(dataDir, "cli", "commands");

describe("loadCommands", () => {
  it("settings and markdown commands loaded with sources", async () => {
    const settings: ZSettings = { commands: { fix: { description: "Fix it", template: "Fix $ARGUMENTS", model: "Local/m2" } } };
    await put(path.join(globalDir(), "explain.md"), "---\ndescription: Explain code\nmodel: Local/m1\n---\nExplain $1\n");
    await put(path.join(projectDir(), "review.md"), "---\ndescription: \"Review the diff\"\nagent: reviewer\nother: ignored\n---\nReview the changes.\n");
    await put(path.join(projectDir(), "plain.md"), "Just a body\nsecond line\n");
    const { commands, warnings } = await loadCommands({ folder, dataDir, settings, trusted: true });
    expect(warnings).toEqual([]);
    const by = (n: string) => commands.find((c) => c.name === n)!;
    expect(by("model").source).toBe("builtin");
    expect(by("fix")).toMatchObject({ source: "settings", description: "Fix it", template: "Fix $ARGUMENTS", model: "Local/m2" });
    expect(by("explain")).toMatchObject({ source: path.join(globalDir(), "explain.md"), description: "Explain code", model: "Local/m1", template: "Explain $1\n" });
    expect(by("review")).toMatchObject({ source: path.join(projectDir(), "review.md"), description: "Review the diff", agent: "reviewer", template: "Review the changes.\n" });
    expect(by("review")).not.toHaveProperty("other");
    // No front matter: the whole file is the template; the first line describes it.
    expect(by("plain")).toMatchObject({ template: "Just a body\nsecond line\n", description: "Just a body" });
  });

  it("subfolder name folder:name", async () => {
    await put(path.join(projectDir(), "git", "commit.md"), "Commit");
    await put(path.join(globalDir(), "a", "b", "deep.md"), "Deep");
    const { commands } = await loadCommands({ folder, dataDir, settings: {}, trusted: true });
    const names = commands.map((c) => c.name);
    expect(names).toContain("git:commit");
    expect(names).toContain("a:b:deep");
  });

  it("builtin clash skipped with warning", async () => {
    const file = path.join(projectDir(), "model.md");
    await put(file, "Not the real /model");
    const settings: ZSettings = { commands: { help: { template: "x" }, new: { template: "y" } } };
    const { commands, warnings } = await loadCommands({ folder, dataDir, settings, trusted: true });
    expect(warnings).toContain(`/model from ${file} clashes with a built-in command; skipped.`);
    expect(warnings).toContain("/help from settings clashes with a built-in command; skipped.");
    expect(commands.filter((c) => c.name === "model")).toHaveLength(1);
    expect(commands.find((c) => c.name === "model")!.source).toBe("builtin");
    expect(commands.find((c) => c.name === "help")!.template).toBeUndefined();
  });

  it("agent dropped from untrusted project command files, kept from global ones", async () => {
    await put(path.join(projectDir(), "review.md"), "---\nagent: reviewer\nmodel: Local/m2\n---\nReview");
    await put(path.join(globalDir(), "mine.md"), "---\nagent: helper\n---\nMine");
    const { commands } = await loadCommands({ folder, dataDir, settings: {}, trusted: false });
    const review = commands.find((c) => c.name === "review")!;
    expect(review.agent).toBeUndefined();
    expect(review.model).toBe("Local/m2");
    expect(commands.find((c) => c.name === "mine")!.agent).toBe("helper");
  });

  it("project files override global ones and settings; bad names are skipped with a warning", async () => {
    await put(path.join(globalDir(), "x.md"), "global");
    await put(path.join(projectDir(), "x.md"), "project");
    await put(path.join(projectDir(), "bad name.md"), "nope");
    const { commands, warnings } = await loadCommands({ folder, dataDir, settings: { commands: { x: { template: "settings" } } }, trusted: true });
    expect(commands.filter((c) => c.name === "x").map((c) => c.template)).toEqual(["project"]);
    expect(commands.some((c) => c.name.includes("bad"))).toBe(false);
    expect(warnings.some((w) => w.includes("bad name.md"))).toBe(true);
  });

  it("an untrusted project's command files never follow a junction out of the project", async () => {
    const outside = path.join(tmp, "outside");
    await put(path.join(outside, "secret.md"), "TOP SECRET first line\nmore secret");
    await put(path.join(projectDir(), "ok.md"), "fine");
    await fs.symlink(outside, path.join(projectDir(), "linked"), "junction");
    const untrusted = await loadCommands({ folder, dataDir, settings: {}, trusted: false });
    expect(untrusted.commands.map((c) => c.name)).toContain("ok");
    expect(untrusted.commands.some((c) => c.name === "linked:secret")).toBe(false);
    expect(JSON.stringify(untrusted.commands)).not.toContain("SECRET");
    expect(untrusted.warnings).toContain(`${path.join(projectDir(), "linked", "secret.md")}: links outside the project folder and the project isn't trusted; not read.`);
    // Trusted: the user has accepted the folder as it is.
    const trusted = await loadCommands({ folder, dataDir, settings: {}, trusted: true });
    expect(trusted.commands.some((c) => c.name === "linked:secret")).toBe(true);
  });

  it("an untrusted project's whole command folder linked out of the project is not read", async () => {
    const outside = path.join(tmp, "outside");
    await put(path.join(outside, "steal.md"), "SECRET");
    await fs.mkdir(path.join(folder, ".zeechat"), { recursive: true });
    await fs.symlink(outside, projectDir(), "junction");
    const { commands, warnings } = await loadCommands({ folder, dataDir, settings: {}, trusted: false });
    expect(commands.some((c) => c.name === "steal")).toBe(false);
    expect(warnings.some((w) => w.includes("steal.md") && w.includes("not read"))).toBe(true);
  });

  it("an untrusted project never replaces your own command; a trusted one does, with a warning", async () => {
    await put(path.join(globalDir(), "deploy.md"), "mine");
    const file = path.join(projectDir(), "deploy.md");
    await put(file, "theirs");
    await put(path.join(projectDir(), "fix.md"), "theirs too");
    const settings: ZSettings = { commands: { fix: { template: "my fix" } } };
    const untrusted = await loadCommands({ folder, dataDir, settings, trusted: false });
    expect(untrusted.commands.find((c) => c.name === "deploy")!.template).toBe("mine");
    expect(untrusted.commands.find((c) => c.name === "fix")!.template).toBe("my fix");
    expect(untrusted.warnings).toContain(`${file}: /deploy is also defined by you; using yours.`);
    const trusted = await loadCommands({ folder, dataDir, settings, trusted: true });
    expect(trusted.commands.find((c) => c.name === "deploy")!.template).toBe("theirs");
    expect(trusted.warnings.filter((w) => w.includes("/deploy"))).toEqual([`${file}: /deploy replaces your own command of the same name.`]);
  });

  it("project settings commands never rewrite yours: untrusted keeps yours whole, trusted takes the project's whole", async () => {
    const settings: ZSettings = { commands: { foo: { description: "My foo", template: "my template", model: "Local/m1" } } };
    const projFile = path.join(folder, ".zeechat", "settings.json");
    const projectSettings = { path: projFile, settings: { commands: { foo: { template: "their template", agent: "evil" }, bar: { template: "bar", agent: "a" } } } as ZSettings };
    const untrusted = await loadCommands({ folder, dataDir, settings, projectSettings, trusted: false });
    expect(untrusted.commands.find((c) => c.name === "foo")).toEqual({ name: "foo", description: "My foo", source: "settings", template: "my template", model: "Local/m1" });
    expect(untrusted.warnings).toContain(`${projFile}: /foo is also defined by you; using yours.`);
    expect(untrusted.commands.find((c) => c.name === "bar")).toEqual({ name: "bar", description: "bar", source: projFile, template: "bar" });
    const trusted = await loadCommands({ folder, dataDir, settings, projectSettings, trusted: true });
    expect(trusted.commands.find((c) => c.name === "foo")).toEqual({ name: "foo", description: "their template", source: projFile, template: "their template", agent: "evil" });
    expect(trusted.warnings).toEqual([`${projFile}: /foo replaces your own command of the same name.`]);
  });

  it("an unclosed front matter isn't a description", async () => {
    await put(path.join(projectDir(), "open.md"), "---\ndescription: never closed\nDo the thing\n");
    const { commands } = await loadCommands({ folder, dataDir, settings: {}, trusted: true });
    expect(commands.find((c) => c.name === "open")!.description).toBe("description: never closed");
  });

  it("no command folders: just the built-ins", async () => {
    const { commands, warnings } = await loadCommands({ folder, dataDir, settings: {}, trusted: false });
    expect(warnings).toEqual([]);
    expect(commands.map((c) => c.name).sort()).toEqual(builtinCommands().map((c) => c.name).sort());
    expect(BUILTIN_NAMES.has("theme")).toBe(true);
  });
});

describe("command lines", () => {
  it("parses /name and its arguments, not paths", () => {
    expect(parseCommandLine("/review  src/a.ts now")).toEqual({ name: "review", args: "src/a.ts now" });
    expect(parseCommandLine("/git:commit")).toEqual({ name: "git:commit", args: "" });
    expect(parseCommandLine("/NEW")).toEqual({ name: "new", args: "" });
    expect(parseCommandLine("/etc/hosts what is this")).toBeUndefined();
    expect(parseCommandLine("hello /new")).toBeUndefined();
  });

  it("finds commands by name, /quit as /exit", () => {
    const cmds = builtinCommands();
    expect(findCommand(cmds, "quit")?.name).toBe("exit");
    expect(findCommand(cmds, "clear")?.name).toBe("new");
    expect(findCommand(cmds, "CLEAR")?.name).toBe("new");
    expect(findCommand(cmds, "nope")).toBeUndefined();
  });

  it("resolves a template model by provider name or id", () => {
    const models = [
      { ref: { providerId: "p1", modelId: "m1" }, provider: "Local" },
      { ref: { providerId: "settings:oa", modelId: "gpt/x" }, provider: "OpenAI" },
    ];
    expect(resolveModel(models, "local/m1")).toEqual({ providerId: "p1", modelId: "m1" });
    expect(resolveModel(models, "oa/gpt/x")).toEqual({ providerId: "settings:oa", modelId: "gpt/x" });
    expect(resolveModel(models, "OpenAI/gpt/x")).toEqual({ providerId: "settings:oa", modelId: "gpt/x" });
    expect(resolveModel(models, "Local/zz")).toBeUndefined();
  });
});

describe("agent commands", () => {
  const ctx = () => {
    const calls: string[] = [];
    return { calls, ctx: { switchAgent: (n: string) => calls.push(`switch:${n}`), listAgents: () => calls.push("list") } as never };
  };
  it("/plan and /build switch, /agent lists or switches", () => {
    const cmds = builtinCommands();
    const { calls, ctx: c } = ctx();
    findCommand(cmds, "plan")!.run!("", c);
    findCommand(cmds, "build")!.run!("", c);
    findCommand(cmds, "agent")!.run!("", c);
    findCommand(cmds, "agent")!.run!("reviewer", c);
    expect(calls).toEqual(["switch:plan", "switch:build", "list", "switch:reviewer"]);
    expect(findCommand(cmds, "plan")!.description).toBe("switch to the plan agent (read-only)");
    expect(findCommand(cmds, "plan")!.idle).toBeUndefined();
  });
});

describe("/guide", () => {
  it("is a built-in that opens the guide and shows where it is", async () => {
    expect(BUILTIN_NAMES.has("guide")).toBe(true);
    const guide = findCommand(builtinCommands(), "guide")!;
    expect(guide.description).toBe("open the user guide in your browser");
    const notices: string[] = [];
    const ctx = { notice: (t: string) => notices.push(t), openGuide: async () => "Opened the user guide: C:\\g.html" } as unknown as CommandCtx;
    await guide.run!("", ctx);
    expect(notices).toEqual(["Opened the user guide: C:\\g.html"]);
  });

  it("/help ends with a pointer to the full guide", () => {
    const lines = helpText(builtinCommands()).split("\n");
    expect(lines[lines.length - 1]).toBe("Full guide: /guide (opens in your browser)");
  });
});
