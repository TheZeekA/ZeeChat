import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describeError, loadSettings, type LoadedSettings } from "./load";
import { mergeSettings } from "./merge";
import { DEFAULTS } from "./schema";

/** Every source merged as written (these tests load the project as trusted unless they say not). */
const merged = (r: LoadedSettings) => mergeSettings([DEFAULTS, ...r.sources.map((s) => s.settings)]);

let root: string;
let folder: string;
let dataDir: string;
let globalFile: string;
let projectFile: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "zc-load-"));
  folder = path.join(root, "repo");
  dataDir = path.join(root, "data");
  await fs.mkdir(path.join(folder, ".git"), { recursive: true });
  globalFile = path.join(dataDir, "cli", "zeechat-terminal-settings.json");
  projectFile = path.join(folder, "zeechat-terminal-settings.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}

const load = (env: NodeJS.ProcessEnv = {}, trustProject = true) => loadSettings({ folder, dataDir, env, trustProject });

describe("loadSettings", () => {
  it("no files → built-in defaults, no sources, no warnings", async () => {
    const r = await load();
    expect(r.sources).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(merged(r).theme).toBe("auto");
  });

  it("parses JSONC with comments and trailing commas", async () => {
    await write(projectFile, '{\n  // a comment\n  "theme": "ember", /* block */\n  "instructions": ["A.md",],\n}\n');
    const r = await load();
    expect(r.warnings).toEqual([]);
    expect(merged(r).theme).toBe("ember");
    expect(merged(r).instructions).toEqual(["A.md"]);
  });

  it("reads a UTF-8 BOM file", async () => {
    await write(projectFile, '\uFEFF{ "theme": "ocean" }');
    expect(merged(await load()).theme).toBe("ocean");
  });

  it("a syntax error shows the line, numbered and trimmed to 120", async () => {
    await write(projectFile, `{\n  "theme": "ember",\n  "tui": 1 "x": "${"y".repeat(200)}"\n}\n`);
    const lines = (await load()).warnings[0].split("\n");
    expect(lines[0]).toContain("zeechat-terminal-settings.json:3:12: expected comma");
    expect(lines[1].startsWith('  3 |   "tui": 1 "x": "yyy')).toBe(true);
    expect(lines[1].length).toBeLessThanOrEqual(6 + 120);
  });

  it("a syntax-error line does not leak a key's value", async () => {
    await write(projectFile, '{\n  "api_key": "sk-secret-value-123" "x": 1\n}\n');
    const w = (await load()).warnings[0];
    expect(w).not.toContain("sk-secret-value-123");
    expect(w).toContain("  2 | ");
  });

  it.each([
    ['"args": ["--api-key", "abcdefgh"] "x": 1', "abcdefgh"],
    ['"args": ["postgres://user:hunter2pw@host/db"] "x": 1', "hunter2pw"],
    ['"command": "run --token=abcd1234" "x": 1', "abcd1234"],
    ['"api_key": 123456789 "x": 1', "123456789"],
    ['"passwd": "pw-value-zz" "x": 1', "pw-value-zz"],
    ['"credentials": "cred-value-zz" "x": 1', "cred-value-zz"],
    ['"auth": "auth-value-zz" "x": 1', "auth-value-zz"],
    ['"dsn": unquotedvalue1 "x": 1', "unquotedvalue1"],
    ['"pat": "patvalue1" "x": 1', "patvalue1"],
    ['"note": "Bearer abc.def.ghi" "x": 1', "abc.def.ghi"],
    ['"a": "ghp_abc" "x": 1', "ghp_abc"],
    ['"a": "AKIAABCDEFGHIJKLMNOP" "x": 1', "AKIAABCDEFGHIJKLMNOP"],
    ['"a": "k3y9Zq8Xw2Lm5Np7Rt1Vb4" "x": 1', "k3y9Zq8Xw2Lm5Np7Rt1Vb4"],
  ])("a syntax-error line hides secrets: %s", async (line, secret) => {
    await write(projectFile, "{\n  " + line + "\n}\n");
    const w = (await load()).warnings[0];
    expect(w).not.toContain(secret);
    expect(w).toContain("  2 |   ");
  });

  it("a syntax-error line with CRLF, tabs and invisible characters is cleaned and keeps indentation", async () => {
    await write(projectFile, '{\r\n\t"theme":\u200B "ember" "x": 1\r\n}\r\n');
    const w = (await load()).warnings[0];
    expect(w.split("\n")[1]).toBe('  2 |  "theme":  "ember" "x": 1');
  });

  it("a schema error shows the line of the bad value", async () => {
    await write(projectFile, '{\n  "theme": "ember",\n  "shell": { "timeout": "soon" }\n}\n');
    const w = (await load()).warnings.join("\n");
    expect(w).toContain('\n  3 |   "shell": { "timeout": "soon" }');
  });

  it("syntax error reports line and column and keeps other files", async () => {
    await write(globalFile, '{ "model": "Global/m" }');
    await write(projectFile, '{\n  // comment\n  "theme": "ember",\n  "tui": 1 "theme": 2\n}\n');
    const r = await load();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("zeechat-terminal-settings.json:4:12: expected comma");
    expect(merged(r).model).toBe("Global/m");
    expect(merged(r).theme).toBe("auto");
    expect(r.sources.map((s) => s.scope)).toEqual(["global"]);
  });

  it("lists the settings files that were skipped because they could not be read", async () => {
    await write(projectFile, '{ "model": "P/m" "theme": "ember" }');
    expect((await load()).unreadable).toEqual([projectFile]);
    await write(projectFile, '{ "model": "P/m" }');
    expect((await load()).unreadable).toEqual([]);
  });

  it("global then project: project wins key by key", async () => {
    await write(globalFile, '{ "model": "G/m", "tui": { "mouse": true } }');
    await write(projectFile, '{ "model": "P/m", "tui": { "scroll_speed": 5 } }');
    const r = await load();
    expect(merged(r).model).toBe("P/m");
    expect(merged(r).tui).toMatchObject({ mouse: true, scroll_speed: 5 });
    expect(r.sources.map((s) => [s.scope, s.path])).toEqual([
      ["global", globalFile],
      ["project", projectFile],
    ]);
  });

  it("flags beat the project file", async () => {
    await write(projectFile, '{ "model": "P/m", "theme": "ember" }');
    const r = await loadSettings({ folder, dataDir, env: {}, flags: { model: "F/m" }, trustProject: true });
    expect(merged(r).model).toBe("F/m");
    expect(merged(r).theme).toBe("ember");
    expect(r.sources.at(-1)?.scope).toBe("flag");
  });

  it("unknown key → did-you-mean warning and the key is ignored", async () => {
    await write(projectFile, '{ "permisions": { "shell": "allow" }, "theme": "ember" }');
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: "permisions" is not a setting. Did you mean "permissions"?`]);
    expect(merged(r).theme).toBe("ember");
    expect(r.sources[0].settings).toEqual({ theme: "ember" });
  });

  it("an unknown key with nothing close has no suggestion", async () => {
    await write(projectFile, '{ "colourscheme": 1 }');
    expect((await load()).warnings).toEqual([`${projectFile}: "colourscheme" is not a setting.`]);
  });

  it("an unknown nested key is dropped with a warning; the rest of the section is kept", async () => {
    await write(projectFile, '{ "tui": { "mous": true, "scroll_speed": 4 } }');
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: "tui.mous" is not a setting. Did you mean "tui.mouse"?`]);
    expect(merged(r).tui?.scroll_speed).toBe(4);
    expect(merged(r).tui).not.toHaveProperty("mous");
  });

  it("a wrong type in one section ignores that section only", async () => {
    await write(projectFile, '{ "tui": { "scroll_speed": "fast" }, "theme": "ember", "shell": { "timeout": "soon" } }');
    const r = await load();
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toContain(`${projectFile}: tui.scroll_speed: expected number`);
    expect(r.warnings[0]).toContain('"tui" ignored');
    expect(r.warnings[1]).toContain("shell.timeout");
    expect(merged(r).theme).toBe("ember");
    expect(merged(r).tui?.scroll_speed).toBeUndefined();
    expect(merged(r).shell).toBeUndefined();
  });

  it("a bad enum value names the choices", async () => {
    await write(projectFile, '{ "tui": { "show_thinking": "sometimes" } }');
    const r = await load();
    expect(r.warnings[0]).toContain('tui.show_thinking: must be one of "collapsed", "expanded", "hidden"');
  });

  it("a root that is not an object is ignored with a warning", async () => {
    await write(projectFile, "[1, 2]");
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: the settings file must be a JSON object.`]);
    expect(r.sources).toEqual([]);
  });

  it("durations: \"30s\", \"2m\", 1500 → milliseconds", async () => {
    await write(
      projectFile,
      JSON.stringify({
        shell: { timeout: "2m" },
        mcp: { servers: { a: { command: ["x"], timeout: "30s" }, b: { command: ["y"], timeout: 1500 }, c: { command: ["z"], timeout: "1h" } } },
      }),
    );
    const r = await load();
    expect(r.warnings).toEqual([]);
    expect(merged(r).shell?.timeout).toBe(120_000);
    expect(merged(r).mcp?.servers?.a.timeout).toBe(30_000);
    expect(merged(r).mcp?.servers?.b.timeout).toBe(1500);
    expect(merged(r).mcp?.servers?.c.timeout).toBe(3_600_000);
  });

  it("substitutes {env:} and {file:} relative to each settings file", async () => {
    await write(path.join(folder, "notes.txt"), "from-file\n");
    await write(projectFile, '{ "model": "{env:ZC_MODEL}", "theme": "{file:notes.txt}" }');
    const r = await load({ ZC_MODEL: "P/env-model" });
    expect(merged(r).model).toBe("P/env-model");
    expect(merged(r).theme).toBe("from-file");
  });

  it("a missing {file:} is a warning prefixed with the settings file", async () => {
    await write(projectFile, '{ "theme": "{file:missing.txt}" }');
    const r = await load();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(`${projectFile}: theme: {file:missing.txt} not found`);
  });

  it("raw keeps the file as written (before substitution)", async () => {
    await write(projectFile, '{ "providers": { "X": { "kind": "openai", "api_key": "{env:ZC_KEY}", "models": [] } } }');
    const r = await load({ ZC_KEY: "sk-secret-123" });
    expect((r.sources[0].raw as any).providers.X.api_key).toBe("{env:ZC_KEY}");
    expect(merged(r).providers?.X.api_key).toBe("sk-secret-123");
  });

  it("secretValues holds api keys, headers and env values, substituted or literal", async () => {
    await write(globalFile, JSON.stringify({ shell: { env: { TOKEN: "shell-env-literal" } } }));
    await write(
      projectFile,
      JSON.stringify({
        providers: { X: { kind: "openai", api_key: "{env:ZC_KEY}", headers: { "x-auth": "Bearer {env:ZC_HDR}" }, models: ["m"] } },
        mcp: { servers: { s: { command: ["npx", "srv"], env: { DEBUG: "mcp-env-literal" } } } },
      }),
    );
    const r = await load({ ZC_KEY: "sk-secret-123", ZC_HDR: "hdr-secret" });
    expect([...r.secretValues].sort()).toEqual(["Bearer hdr-secret", "hdr-secret", "mcp-env-literal", "shell-env-literal", "sk-secret-123"].sort());
  });

  it("permission tool names: any case is the tool; a misspelled one is warned about with a did-you-mean", async () => {
    await write(
      projectFile,
      JSON.stringify({
        permissions: { bash: { "rm *": "deny" }, Edit: "deny", READ: { "./.env": "deny" }, shel: { x: "deny" }, frobnicate: "ask" },
        agents: { a: { permissions: { WebFetch: "deny", Shell: { "git push*": "deny" } } } },
      }),
    );
    const r = await load();
    const s = r.sources[0].settings;
    expect(s.permissions).toEqual({ edit: "deny", read: { "./.env": "deny" } });
    expect(s.agents?.a.permissions).toEqual({ shell: { "git push*": "deny" } });
    expect(r.warnings).toEqual([
      `${projectFile}: permissions: "bash" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "shell"?`,
      `${projectFile}: permissions: "shel" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "shell"?`,
      `${projectFile}: permissions: "frobnicate" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored.`,
      `${projectFile}: agents.a.permissions: "WebFetch" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "fetch_url"?`,
    ]);
  });

  it("two keys for one permission tool: the first is kept, with a warning", async () => {
    await write(projectFile, '{ "permissions": { "edit": { "src/**": "deny" }, "EDIT": "allow" } }');
    const r = await load();
    expect(r.sources[0].settings.permissions).toEqual({ edit: { "src/**": "deny" } });
    expect(r.warnings).toEqual([`${projectFile}: permissions: "EDIT" and "edit" are the same tool; "EDIT" is ignored.`]);
  });

  it("a substituted piece is a secret on its own, in any field (R20)", async () => {
    await write(path.join(folder, "tok.txt"), "file-token-xyz\n");
    await write(
      projectFile,
      JSON.stringify({
        model: "{env:ZC_MODEL}",
        shell: { env: { A: "pre-{file:tok.txt}-post" } },
        mcp: { servers: { s: { command: ["x"], env: { B: "x{env:ZC_SHORT}", C: "{env:ZC_MCP}/y" } } } },
      }),
    );
    const r = await load({ ZC_MODEL: "P/model-name", ZC_SHORT: "ab", ZC_MCP: "mcp-piece" });
    expect(r.secretValues.has("file-token-xyz")).toBe(true);
    expect(r.secretValues.has("pre-file-token-xyz-post")).toBe(true);
    expect(r.secretValues.has("mcp-piece")).toBe(true);
    expect(r.secretValues.has("ab")).toBe(false); // too short to mask safely
    // Outside the api_key/headers/env fields too: a token can be anywhere `{env:}` reaches.
    expect(r.secretValues.has("P/model-name")).toBe(true);
  });

  it("one bad provider, command or MCP server drops only that entry", async () => {
    await write(
      projectFile,
      JSON.stringify({
        providers: { Good: { kind: "openai", models: ["m"] }, Bad: { kind: "nope", models: [] } },
        commands: { ok: { template: "hi" }, broken: { description: "no template" } },
        mcp: { servers: { a: { command: ["x"] }, b: { command: [] } }, disabled: ["d"] },
      }),
    );
    const r = await load();
    expect(Object.keys(merged(r).providers ?? {})).toEqual(["Good"]);
    expect(Object.keys(merged(r).commands ?? {})).toEqual(["ok"]);
    expect(Object.keys(merged(r).mcp?.servers ?? {})).toEqual(["a"]);
    expect(merged(r).mcp?.disabled).toEqual(["d"]);
    expect(r.warnings).toHaveLength(3);
    expect(r.warnings[0]).toContain('providers.Bad.kind: must be one of');
    expect(r.warnings[0]).toContain('"providers.Bad" ignored.');
    expect(r.warnings[1]).toContain('commands.broken.template: expected string; "commands.broken" ignored.');
    expect(r.warnings[2]).toContain('mcp.servers.b.command: needs at least 1 item(s); "mcp.servers.b" ignored.');
  });

  it("an unknown key inside an entry gets a did-you-mean and the entry is kept", async () => {
    await write(projectFile, JSON.stringify({ providers: { OR: { kind: "openai", base_ur: "https://x", models: [] } } }));
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: "providers.OR.base_ur" is not a setting. Did you mean "providers.OR.base_url"?`]);
    expect(merged(r).providers?.OR).toEqual({ kind: "openai", models: [] });
  });

  it("durations must be positive", async () => {
    await write(projectFile, JSON.stringify({ shell: { timeout: 0 }, mcp: { servers: { a: { command: ["x"], timeout: "0s" } } } }));
    const r = await load();
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toContain("shell.timeout");
    expect(r.warnings[1]).toContain("mcp.servers.a.timeout");
    expect(merged(r).shell).toBeUndefined();
    expect(merged(r).mcp?.servers).toEqual({});
  });

  it("shell.timeout over 10m is clamped with a warning", async () => {
    await write(projectFile, JSON.stringify({ shell: { timeout: "15m" } }));
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: shell.timeout is more than 10m; using 10m.`]);
    expect(merged(r).shell?.timeout).toBe(600_000);
  });

  it("secrets never appear in warnings", async () => {
    await write(
      projectFile,
      JSON.stringify({ providers: { X: { kind: "nope", api_key: "{env:ZC_KEY}", headers: { h: 5 }, models: [] } }, shell: { env: { A: "{env:ZC_KEY}" }, timeout: "x" } }),
    );
    const r = await load({ ZC_KEY: "sk-secret-123" });
    expect(r.warnings.length).toBeGreaterThan(0);
    for (const w of r.warnings) expect(w).not.toContain("sk-secret-123");
  });

  it("phase-2+ keys are accepted silently", async () => {
    await write(path.join(folder, ".zeechat", "prompts", "none.md"), "Review.");
    await write(
      projectFile,
      JSON.stringify({
        agents: { reviewer: { description: "d", mode: "subagent", prompt: "{file:.zeechat/prompts/none.md}", tools: { edit: false }, permissions: { shell: { "git diff*": "allow" } } } },
        lsp: { typescript: { enabled: true }, x: { command: ["x", "--stdio"], extensions: [".x"], root_markers: ["x.proj"] } },
        formatter: { prettier: { command: ["npx", "prettier", "--write", "$FILE"], extensions: [".ts"] } },
        plugins: ["./p.js", { path: "C:/tools/p", options: { a: 1 } }],
        snapshots: false,
        compaction: { auto: false, keep_tokens: 15000, buffer: "15%" },
      }),
    );
    const r = await load();
    expect(r.warnings).toEqual([]);
    expect(merged(r).snapshots).toBe(false);
    expect(merged(r).compaction?.auto).toBe(false);
    expect(merged(r).agents?.reviewer.mode).toBe("subagent");
  });

  it("the spec's full example loads with no warnings", async () => {
    const example = await fs.readFile(path.join(import.meta.dirname, "fixtures", "spec-example.jsonc"), "utf8");
    await write(projectFile, example);
    // Agents are substituted like every other key: the example's prompt file must exist.
    await write(path.join(folder, ".zeechat", "prompts", "reviewer.md"), "Review the diff.");
    const r = await load({ OPENROUTER_API_KEY: "sk-or-1234", PW_DEBUG: "1" });
    expect(r.warnings).toEqual([]);
    expect(merged(r).shell?.timeout).toBe(120_000);
    expect(merged(r).providers?.OpenRouter.api_key).toBe("sk-or-1234");
    expect(r.secretValues.has("sk-or-1234")).toBe(true);
    // permissions are kept per source, not merged
    expect(merged(r).permissions).toBeUndefined();
    expect(r.sources[0].settings.permissions?.fetch_url).toBe("ask");
  });
});

describe("untrusted project file (R4)", () => {
  it("{env:} is not substituted in an untrusted project file; the global file still is", async () => {
    await write(globalFile, '{ "small_model": "{env:ZC_G}" }');
    await write(projectFile, '{ "model": "{env:ZC_MODEL}", "shell": { "env": { "K": "{env:ZC_KEY}" } } }');
    const r = await load({ ZC_MODEL: "P/m", ZC_KEY: "sk-very-secret", ZC_G: "G/s" }, false);
    const project = r.sources.find((s) => s.scope === "project")!;
    expect(project.trusted).toBe(false);
    expect(project.settings.model).toBe("");
    expect(project.settings.shell?.env?.K).toBe("");
    expect(r.sources.find((s) => s.scope === "global")!.trusted).toBe(true);
    expect(merged(r).small_model).toBe("G/s");
    expect(r.warnings).toEqual([
      `${projectFile}: {env:ZC_MODEL} is used only after you trust this folder`,
      `${projectFile}: {env:ZC_KEY} is used only after you trust this folder`,
    ]);
    expect(r.secretValues.has("sk-very-secret")).toBe(false);
  });

  it("{file:} reads only files inside the project folder before trust", async () => {
    await write(path.join(folder, "inside.txt"), "in-repo");
    await write(path.join(root, "outside.txt"), "aws-secret-value");
    await write(projectFile, '{ "theme": "{file:inside.txt}", "model": "{file:../outside.txt}" }');
    const r = await load({}, false);
    const project = r.sources.find((s) => s.scope === "project")!;
    expect(project.settings.theme).toBe("in-repo");
    expect(project.settings.model).toBe("");
    expect(r.warnings).toEqual([`${projectFile}: {file:../outside.txt} is outside this folder and is used only after you trust it`]);
    expect(JSON.stringify(r)).not.toContain("aws-secret-value");

    const trusted = await load({}, true);
    expect(trusted.sources.find((s) => s.scope === "project")!.settings.model).toBe("aws-secret-value");
  });

  it("a link inside the project that points outside it is outside (real path)", async () => {
    await write(path.join(root, "secrets", "key.txt"), "linked-secret");
    await fs.symlink(path.join(root, "secrets"), path.join(folder, "link"), "junction");
    await write(projectFile, '{ "model": "{file:link/key.txt}" }');
    const r = await load({}, false);
    expect(r.sources[0].settings.model).toBe("");
    expect(r.warnings[0]).toContain("{file:link/key.txt} is outside this folder");
  });

  it("agents are substituted under the same trust rules as every other key", async () => {
    await write(path.join(folder, "prompts", "rev.md"), "Review carefully.");
    await write(path.join(root, "outside.md"), "outside-prompt-text");
    await write(globalFile, JSON.stringify({ agents: { mine: { prompt: "{env:ZC_G}" } } }));
    await write(
      projectFile,
      JSON.stringify({
        agents: {
          rev: { prompt: "{file:prompts/rev.md}" },
          env: { prompt: "{env:ZC_P}" },
          out: { prompt: "{file:../outside.md}" },
        },
      }),
    );
    const r = await load({ ZC_G: "global-agent-prompt", ZC_P: "project-env-prompt" }, false);
    const project = r.sources.find((s) => s.scope === "project")!;
    expect(project.settings.agents?.rev.prompt).toBe("Review carefully.");
    expect(project.settings.agents?.env.prompt).toBe("");
    expect(project.settings.agents?.out.prompt).toBe("");
    expect(r.sources.find((s) => s.scope === "global")!.settings.agents?.mine.prompt).toBe("global-agent-prompt");
    expect(r.warnings).toEqual([
      `${projectFile}: {env:ZC_P} is used only after you trust this folder`,
      `${projectFile}: {file:../outside.md} is outside this folder and is used only after you trust it`,
    ]);
    expect(JSON.stringify(r)).not.toContain("outside-prompt-text");
    expect(JSON.stringify(r)).not.toContain("project-env-prompt");
    // A prompt read from a file is the agent's text, not a secret; an {env:} value still is.
    expect(r.secretValues.has("Review carefully.")).toBe(false);
    expect(r.secretValues.has("global-agent-prompt")).toBe(true);

    const trusted = await load({ ZC_P: "project-env-prompt" }, true);
    const tp = trusted.sources.find((s) => s.scope === "project")!.settings.agents;
    expect(tp?.env.prompt).toBe("project-env-prompt");
    expect(tp?.out.prompt).toBe("outside-prompt-text");
    expect(trusted.secretValues.has("outside-prompt-text")).toBe(false);
  });

  it("a .zeechat/settings.json may read files anywhere in the project folder", async () => {
    await write(path.join(folder, "opts.txt"), "from-root");
    await write(path.join(folder, ".zeechat", "settings.json"), '{ "theme": "{file:../opts.txt}" }');
    const r = await load({}, false);
    expect(r.sources[0].settings.theme).toBe("from-root");
    expect(r.warnings).toEqual([]);
    expect(Object.keys(r.sources[0].fileDigests)).toEqual(['["theme"]']);
    expect(JSON.stringify(r.sources[0].fileDigests)).not.toContain("from-root");
  });
});

describe("describeError", () => {
  it("unknown key at a nested level suggests within that level", () => {
    expect(describeError("f.json", { code: "unrecognized_keys", keys: ["timout"], path: ["shell"], message: "", input: {} } as never)).toBe(
      'f.json: "shell.timout" is not a setting. Did you mean "shell.timeout"?',
    );
  });

  it("unknown key inside a named entry suggests the entry's keys", () => {
    expect(
      describeError("f.json", { code: "unrecognized_keys", keys: ["base_ur"], path: ["providers", "OpenRouter"], message: "", input: {} } as never),
    ).toBe('f.json: "providers.OpenRouter.base_ur" is not a setting. Did you mean "providers.OpenRouter.base_url"?');
  });
});

describe("{secret:} placeholders", () => {
  it("are kept in the user's file mcp env and are not themselves masked", async () => {
    await write(globalFile, '{ "mcp": { "servers": { "gh": { "command": ["x.exe"], "env": { "T": "{secret:TOKEN}" } } } } }');
    const r = await load();
    expect(r.warnings).toEqual([]);
    expect(merged(r).mcp?.servers?.gh.env).toEqual({ T: "{secret:TOKEN}" });
    expect(r.secretValues.has("{secret:TOKEN}")).toBe(false);
  });

  it("are refused in a project file, trusted or not", async () => {
    await write(projectFile, '{ "mcp": { "servers": { "gh": { "command": ["x.exe"], "env": { "T": "{secret:TOKEN}" } } } } }');
    for (const trusted of [true, false]) {
      const r = await load({}, trusted);
      expect(r.sources[0].settings.mcp?.servers?.gh.env).toEqual({ T: "" });
      expect(r.warnings).toEqual([`${projectFile}: mcp.servers.gh.env.T: {secret:TOKEN} is not allowed in a project settings file (left empty)`]);
    }
  });
});
