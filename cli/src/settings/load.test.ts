import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describeError, loadSettings } from "./load";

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

const load = (env: NodeJS.ProcessEnv = {}) => loadSettings({ folder, dataDir, env });

describe("loadSettings", () => {
  it("no files → built-in defaults, no sources, no warnings", async () => {
    const r = await load();
    expect(r.sources).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.settings.theme).toBe("scarlet");
  });

  it("parses JSONC with comments and trailing commas", async () => {
    await write(projectFile, '{\n  // a comment\n  "theme": "ember", /* block */\n  "instructions": ["A.md",],\n}\n');
    const r = await load();
    expect(r.warnings).toEqual([]);
    expect(r.settings.theme).toBe("ember");
    expect(r.settings.instructions).toEqual(["A.md"]);
  });

  it("reads a UTF-8 BOM file", async () => {
    await write(projectFile, '\uFEFF{ "theme": "ocean" }');
    expect((await load()).settings.theme).toBe("ocean");
  });

  it("syntax error reports line and column and keeps other files", async () => {
    await write(globalFile, '{ "model": "Global/m" }');
    await write(projectFile, '{\n  // comment\n  "theme": "ember",\n  "tui": 1 "theme": 2\n}\n');
    const r = await load();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("zeechat-terminal-settings.json:4:12: expected comma");
    expect(r.settings.model).toBe("Global/m");
    expect(r.settings.theme).toBe("scarlet");
    expect(r.sources.map((s) => s.scope)).toEqual(["global"]);
  });

  it("global then project: project wins key by key", async () => {
    await write(globalFile, '{ "model": "G/m", "tui": { "mouse": true } }');
    await write(projectFile, '{ "model": "P/m", "tui": { "scroll_speed": 5 } }');
    const r = await load();
    expect(r.settings.model).toBe("P/m");
    expect(r.settings.tui).toMatchObject({ mouse: true, scroll_speed: 5 });
    expect(r.sources.map((s) => [s.scope, s.path])).toEqual([
      ["global", globalFile],
      ["project", projectFile],
    ]);
  });

  it("flags beat the project file", async () => {
    await write(projectFile, '{ "model": "P/m", "theme": "ember" }');
    const r = await loadSettings({ folder, dataDir, env: {}, flags: { model: "F/m" } });
    expect(r.settings.model).toBe("F/m");
    expect(r.settings.theme).toBe("ember");
    expect(r.sources.at(-1)?.scope).toBe("flag");
  });

  it("unknown key → did-you-mean warning and the key is ignored", async () => {
    await write(projectFile, '{ "permisions": { "shell": "allow" }, "theme": "ember" }');
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: "permisions" is not a setting. Did you mean "permissions"?`]);
    expect(r.settings.theme).toBe("ember");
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
    expect(r.settings.tui?.scroll_speed).toBe(4);
    expect(r.settings.tui).not.toHaveProperty("mous");
  });

  it("a wrong type in one section ignores that section only", async () => {
    await write(projectFile, '{ "tui": { "scroll_speed": "fast" }, "theme": "ember", "shell": { "timeout": "soon" } }');
    const r = await load();
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toContain(`${projectFile}: tui.scroll_speed: expected number`);
    expect(r.warnings[0]).toContain('"tui" ignored');
    expect(r.warnings[1]).toContain("shell.timeout");
    expect(r.settings.theme).toBe("ember");
    expect(r.settings.tui?.scroll_speed).toBeUndefined();
    expect(r.settings.shell).toBeUndefined();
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
    expect(r.settings.shell?.timeout).toBe(120_000);
    expect(r.settings.mcp?.servers?.a.timeout).toBe(30_000);
    expect(r.settings.mcp?.servers?.b.timeout).toBe(1500);
    expect(r.settings.mcp?.servers?.c.timeout).toBe(3_600_000);
  });

  it("substitutes {env:} and {file:} relative to each settings file", async () => {
    await write(path.join(folder, "notes.txt"), "from-file\n");
    await write(projectFile, '{ "model": "{env:ZC_MODEL}", "theme": "{file:notes.txt}" }');
    const r = await load({ ZC_MODEL: "P/env-model" });
    expect(r.settings.model).toBe("P/env-model");
    expect(r.settings.theme).toBe("from-file");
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
    expect(r.settings.providers?.X.api_key).toBe("sk-secret-123");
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

  it("a substituted piece is a secret on its own; pieces outside secret fields are not", async () => {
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
    expect(r.secretValues.has("P/model-name")).toBe(false);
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
    expect(Object.keys(r.settings.providers ?? {})).toEqual(["Good"]);
    expect(Object.keys(r.settings.commands ?? {})).toEqual(["ok"]);
    expect(Object.keys(r.settings.mcp?.servers ?? {})).toEqual(["a"]);
    expect(r.settings.mcp?.disabled).toEqual(["d"]);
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
    expect(r.settings.providers?.OR).toEqual({ kind: "openai", models: [] });
  });

  it("durations must be positive", async () => {
    await write(projectFile, JSON.stringify({ shell: { timeout: 0 }, mcp: { servers: { a: { command: ["x"], timeout: "0s" } } } }));
    const r = await load();
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toContain("shell.timeout");
    expect(r.warnings[1]).toContain("mcp.servers.a.timeout");
    expect(r.settings.shell).toBeUndefined();
    expect(r.settings.mcp?.servers).toEqual({});
  });

  it("shell.timeout over 10m is clamped with a warning", async () => {
    await write(projectFile, JSON.stringify({ shell: { timeout: "15m" } }));
    const r = await load();
    expect(r.warnings).toEqual([`${projectFile}: shell.timeout is more than 10m; using 10m.`]);
    expect(r.settings.shell?.timeout).toBe(600_000);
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
    expect(r.settings.snapshots).toBe(false);
    expect(r.settings.compaction?.auto).toBe(false);
    expect(r.settings.agents?.reviewer.mode).toBe("subagent");
  });

  it("the spec's full example loads with no warnings", async () => {
    const example = await fs.readFile(path.join(import.meta.dirname, "fixtures", "spec-example.jsonc"), "utf8");
    await write(projectFile, example);
    const r = await load({ OPENROUTER_API_KEY: "sk-or-1234" });
    expect(r.warnings).toEqual([]);
    expect(r.settings.shell?.timeout).toBe(120_000);
    expect(r.settings.providers?.OpenRouter.api_key).toBe("sk-or-1234");
    expect(r.secretValues.has("sk-or-1234")).toBe(true);
    // permissions are kept per source, not merged
    expect(r.settings.permissions).toBeUndefined();
    expect(r.sources[0].settings.permissions?.fetch_url).toBe("ask");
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
