import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setUserSetting } from "../settings/writeSettings";
import type { McpStatus } from "./control";
import {
  argProblem,
  buildServer,
  installWarning,
  McpInstaller,
  McpUpdates,
  parsePathOutput,
  installPreview,
  needsNewSettings,
  envProblem,
  pinnedPackage,
  planInstall,
  safeServerName,
  withFreshPath,
  type InstallPlan,
  type McpWriter,
} from "./install";
import { parseEntry, type RegistryEntry } from "./registry";
import { MAX_SECRET_CHARS } from "./secrets";

const fixture = (name: string) => JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8")) as { servers: unknown[] };
const entries = (name: string) => fixture(name).servers.flatMap((s) => parseEntry(s) ?? []);
const byName = (list: RegistryEntry[], name: string) => list.find((e) => e.server.name === name)!;
const odd = entries("registry-odd.json");
const real = entries("registry-search.json");

const plan = (e: RegistryEntry): InstallPlan => {
  const r = planInstall(e);
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
};
const reason = (e: RegistryEntry) => {
  const r = planInstall(e);
  return r.ok ? undefined : r.reason;
};

describe("planInstall (Review Focus 2: odd registry data)", () => {
  it("recorded entries: npm and PyPI stdio installable and pinned; OCI-only/mcpb/remote-only not", () => {
    expect(plan(byName(real, "com.mcparmory/github"))).toMatchObject({ runner: "uvx", source: "PyPI", pinned: "mcparmory-github==1.0.6" });
    const aindf = plan(byName(real, "io.github.0design/aindf"));
    expect(aindf).toMatchObject({ runner: "npx", pinned: "@ai-native-design-framework/kit@0.2.1" });
    expect(aindf.fields).toEqual([expect.objectContaining({ label: "bundle_path", required: true, secret: false })]);
    expect(plan(byName(real, "com.mambabuilt/mcp-github-followers-following-export")).fields).toEqual([
      expect.objectContaining({ label: "APIFY_TOKEN", required: true, secret: true }),
    ]);
    expect(reason(byName(real, "io.github.0Xflacko/justclip"))).toMatch(/Only mcpb packages/);
    const remote = entries("registry-remote.json")[0];
    expect(reason(remote)).toBe("Online service: not supported yet.");
  });

  it("no packages: the reason, nothing to install", () => {
    expect(reason(byName(odd, "io.example/nothing"))).toBe("The registry lists no package to install.");
  });

  it("several packages: npm stdio preferred over OCI and PyPI; args with choices, defaults, secrets", () => {
    const p = plan(odd.find((e) => e.server.name.startsWith("io.github.example/My"))!);
    expect(p.runner).toBe("npx");
    expect(p.identifier).toBe("@example/quoted-mcp");
    expect(p.title).not.toMatch(/[\u0000-\u001f]/);
    expect(p.fields.map((f) => [f.label, f.required, f.secret, f.choices ?? null, f.default ?? null])).toEqual([
      ["--mode", true, false, ["read", "write"], "read"],
      ["root_dir", true, false, null, null],
      ["--log", false, false, null, null],
      ["QUOTED_API_KEY", true, true, null, null],
      ["QUOTED_REGION", false, false, ["eu", "us"], "eu"],
      ["QUOTED_OPTIONAL_TOKEN", false, true, null, null],
    ]);
  });

  it("refuses unsafe or unusable data with the reason", () => {
    expect(reason(byName(odd, "io.example/bad-quote-arg"))).toMatch(/contains " % or !/);
    expect(reason(byName(odd, "io.example/bad-env-name"))).toMatch(/invalid name/);
    expect(reason(byName(odd, "io.example/secret-arg"))).toMatch(/secret on the command line/);
    expect(reason(byName(odd, "io.example/unpinned"))).toMatch(/can't be pinned/);
    expect(reason(byName(odd, "io.example/file-ref"))).toMatch(/\{env:, \{file: or \{secret:/);
    expect(reason(byName(odd, "io.example/http-only"))).toMatch(/only stdio/);
  });

  it("env names that change where the package comes from are refused, any case", () => {
    expect(reason(byName(odd, "io.example/redirect"))).toBe("It sets Npm_Config_Registry, which changes where the package comes from or how its download is checked.");
    const withEnv = (name: string) =>
      reason(parseEntry({ server: { name: "a/b", version: "1.0.0", packages: [{ registryType: "pypi", identifier: "b", version: "1.0.0", environmentVariables: [{ name }] }] } })!);
    for (const n of [
      "UV_INDEX_URL", "uv_default_index", "UV_EXTRA_INDEX_URL", "PIP_INDEX_URL", "PYTHONPATH", "NODE_OPTIONS", "node_path", "Path", "PATHEXT", "ComSpec", "SystemRoot",
      "HOME", "UserProfile", "APPDATA", "localappdata", "HTTP_PROXY", "https_proxy", "All_Proxy", "no_proxy", "SSL_CERT_FILE", "ssl_cert_dir",
      "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "curl_ca_bundle",
    ]) {
      expect(withEnv(n), n).toMatch(/changes where the package comes from/);
    }
    expect(withEnv("HOMEPAGE_URL")).toBeUndefined();
    expect(withEnv("GITHUB_TOKEN")).toBeUndefined();
  });

  it("an enormous description with control characters is cleaned and capped for the title", () => {
    const e = parseEntry({ server: { name: "a/b", title: `T\u001b]8;;x\u0007${"y".repeat(10_000)}`, version: "1.0.0", packages: [{ registryType: "npm", identifier: "b", version: "1.0.0" }] } })!;
    const p = plan(e);
    expect(p.title.length).toBeLessThanOrEqual(80);
    expect(p.title).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("a package from another npm registry is refused", () => {
    const e = parseEntry({ server: { name: "a/b", version: "1.0.0", packages: [{ registryType: "npm", registryBaseUrl: "https://evil.example", identifier: "b", version: "1.0.0" }] } })!;
    expect(reason(e)).toMatch(/another npm registry/);
  });
});

describe("buildServer", () => {
  const quoted = () => plan(odd.find((e) => e.server.name.startsWith("io.github.example/My"))!);
  const keys = (p: InstallPlan) => Object.fromEntries(p.fields.map((f) => [f.label, f.key]));

  it("pinned command, form values in place, secrets as {secret:VAR} only", () => {
    const p = quoted();
    const k = keys(p);
    const r = buildServer(p, { [k["--mode"]]: "write", [k.root_dir]: "C:\\work", [k.QUOTED_API_KEY]: "sk-very-secret", [k.QUOTED_REGION]: "us" }, "C:\\node\\npx.cmd");
    if ("error" in r) throw new Error(r.error);
    expect(r.command).toEqual(["C:\\node\\npx.cmd", "-y", "@example/quoted-mcp@2.1.0", "serve", "--mode", "write", "C:\\work"]);
    expect(r.env).toEqual({ QUOTED_API_KEY: "{secret:QUOTED_API_KEY}", QUOTED_REGION: "us", QUOTED_FIXED: "on" });
    expect(r.secrets).toEqual([{ name: "QUOTED_API_KEY", value: "sk-very-secret" }]);
    expect(JSON.stringify({ command: r.command, env: r.env })).not.toContain("sk-very-secret");
  });

  it("required missing, a value outside the choices, unsafe typed values, a too-long secret", () => {
    const p = quoted();
    const k = keys(p);
    const base = { [k["--mode"]]: "read", [k.root_dir]: "C:\\w", [k.QUOTED_API_KEY]: "s" };
    expect(buildServer(p, { ...base, [k.root_dir]: "" }, "npx")).toEqual({ error: "root_dir is required." });
    expect(buildServer(p, { ...base, [k["--mode"]]: "admin" }, "npx")).toMatchObject({ error: expect.stringMatching(/must be one of/) });
    expect(buildServer(p, { ...base, [k.root_dir]: 'C:\\a" & calc' }, "npx")).toMatchObject({ error: expect.stringMatching(/" % or !/) });
    expect(buildServer(p, { ...base, [k.root_dir]: "%USERPROFILE%" }, "npx")).toMatchObject({ error: expect.stringMatching(/" % or !/) });
    expect(buildServer(p, { ...base, [k.root_dir]: "{env:HOME}" }, "npx")).toMatchObject({ error: expect.stringMatching(/\{env:/) });
    expect(buildServer(p, { ...base, [k.QUOTED_API_KEY]: "x".repeat(MAX_SECRET_CHARS + 1) }, "npx")).toMatchObject({ error: expect.stringMatching(/Too long/) });
  });

  it("argProblem: quotes, percent, bang, control and bidi characters", () => {
    for (const bad of ['a"b', "50%", "hi!", "a\nb", "a\u202Eb"]) expect(argProblem(bad)).toBeDefined();
    expect(argProblem("C:\\Program Files\\x")).toBeUndefined();
  });
});

describe("safeServerName", () => {
  it("last part, lower-cased, [a-z0-9-], dashes collapsed; -2, -3 on a clash; never empty", () => {
    const none = () => false;
    expect(safeServerName("io.github.foo/bar-mcp", none)).toBe("bar-mcp");
    expect(safeServerName('io.github.example/My "Quoted" Server!', none)).toBe("my-quoted-server");
    expect(safeServerName("x/___", none)).toBe("server");
    expect(safeServerName("x/" + "a".repeat(200), none)).toHaveLength(48);
    const taken = new Set(["bar-mcp", "bar-mcp-2"]);
    expect(safeServerName("io.github.foo/bar-mcp", (n) => taken.has(n))).toBe("bar-mcp-3");
  });
});

describe("PATH from the registry", () => {
  it("parses the UTF-8 output (non-ASCII folders kept) and puts the new folders in front of the session's PATH (machine first, then user)", () => {
    const out = "C:\\Users\\Zoë\\bin;C:\\x\r\n<<zeechat-path>>\r\nC:\\Windows\\system32\r\n";
    expect(parsePathOutput(out)).toEqual({ user: "C:\\Users\\Zoë\\bin;C:\\x", machine: "C:\\Windows\\system32" });
    expect(parsePathOutput("error")).toEqual({});
    expect(parsePathOutput("\r\n<<zeechat-path>>\r\nM\r\n")).toEqual({ machine: "M" });
    const env = withFreshPath({ Path: "C:\\launcher;old", USERPROFILE: "C:\\u" }, { user: "%USERPROFILE%\\bin;%NOPE%\\x;U;OLD\\", machine: "M" });
    expect(env).toEqual({ PATH: "M;C:\\u\\bin;U;C:\\launcher;old", USERPROFILE: "C:\\u" });
    expect(withFreshPath({ PATH: "old" }, {})).toEqual({ PATH: "old" });
    expect(withFreshPath({ PATH: "old;M" }, { machine: "m" })).toEqual({ PATH: "old;M" });
  });
});

describe("McpInstaller", () => {
  let tmp: string;
  let bin: string;
  let userFile: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcpinst-"));
    bin = path.join(tmp, "bin");
    await fs.mkdir(bin);
    userFile = path.join(tmp, "settings.json");
    await fs.writeFile(userFile, "{\n  // mine\n}\n");
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const env = () => ({ PATH: bin, PATHEXT: ".com;.exe;.bat;.cmd" });
  function writer(opts: { start?: (name: string) => Promise<McpStatus>; addFails?: boolean } = {}) {
    const listed: McpStatus[] = [{ name: "my-quoted-server", origin: "settings", state: "off", tools: 0, command: "" }];
    const control: McpWriter & { added: Array<[string, unknown]> } = {
      added: [],
      list: () => listed,
      add: vi.fn(async (name: string, server: { command: string[]; env?: Record<string, string> }) => {
        if (opts.addFails) throw new Error("disk full");
        control.added.push([name, server]);
        await setUserSetting(userFile, ["mcp", "servers", name], server);
        listed.push({ name, origin: "settings", state: "off", tools: 0, command: server.command.join(" ") });
      }),
      start: vi.fn(opts.start ?? (async (name: string) => ({ name, origin: "settings" as const, state: "running" as const, tools: 4, command: "" }))),
    };
    return control;
  }
  const quoted = () => plan(odd.find((e) => e.server.name.startsWith("io.github.example/My"))!);
  const values = (p: InstallPlan, v: Record<string, string>) => Object.fromEntries(p.fields.flatMap((f) => (v[f.label] !== undefined ? [[f.key, v[f.label]]] : [])));

  it("stores secrets, writes settings (no secret in the file, comments kept), starts it; name avoids a clash", async () => {
    await fs.writeFile(path.join(bin, "npx.cmd"), "");
    const control = writer();
    const secrets: string[] = [];
    const inst = new McpInstaller({ control, env: env(), setSecret: async (s, n, v) => void secrets.push(`${s}:${n}:${v}`), deleteSecret: vi.fn() });
    const p = quoted();
    const r = await inst.install(p, values(p, { "--mode": "read", root_dir: "C:\\w", QUOTED_API_KEY: "sk-SECRET-1" }));
    expect(r.error).toBeUndefined();
    expect(r.name).toBe("my-quoted-server-2");
    expect(secrets).toEqual(["my-quoted-server-2:QUOTED_API_KEY:sk-SECRET-1"]);
    const text = await fs.readFile(userFile, "utf8");
    expect(text).toContain("// mine");
    expect(text).not.toContain("sk-SECRET-1");
    expect(text).toContain('"{secret:QUOTED_API_KEY}"');
    expect(text).toContain(JSON.stringify(path.join(bin, "npx.cmd")));
    expect(r.status?.state).toBe("running");
  });

  it("a secret-sounding variable without isSecret is a secret: masked field, Credential Manager, {secret:VAR}, not in the file", async () => {
    await fs.writeFile(path.join(bin, "npx.cmd"), "");
    const p = plan(
      parseEntry({
        server: {
          name: "a/keyed",
          version: "1.0.0",
          packages: [{ registryType: "npm", identifier: "keyed", version: "1.0.0", environmentVariables: [{ name: "FOO_API_KEY", isRequired: true, default: "dflt" }, { name: "FOO_REGION" }, { name: "FOO_TOKEN_HEADER", value: "x-token" }] }],
        },
      })!,
    );
    expect(p.fields.map((f) => [f.label, f.secret, f.default ?? null])).toEqual([
      ["FOO_API_KEY", true, null],
      ["FOO_REGION", false, null],
    ]);
    const secrets: string[] = [];
    const inst = new McpInstaller({ control: writer(), userFile, env: env(), setSecret: async (s, n, v) => void secrets.push(`${s}:${n}:${v}`), deleteSecret: async () => {} });
    const r = await inst.install(p, values(p, { FOO_API_KEY: "sk-TYPED-123", FOO_REGION: "eu" }));
    expect(r.error).toBeUndefined();
    expect(secrets).toEqual(["keyed:FOO_API_KEY:sk-TYPED-123"]);
    const text = await fs.readFile(userFile, "utf8");
    expect(text).toContain('"FOO_API_KEY": "{secret:FOO_API_KEY}"');
    expect(text).toContain('"FOO_TOKEN_HEADER": "x-token"');
    expect(text).not.toContain("sk-TYPED-123");
  });

  it("a name already in your settings file (any case) is refused before any secret is stored or deleted", async () => {
    await fs.writeFile(path.join(bin, "npx.cmd"), "");
    await setUserSetting(userFile, ["mcp", "servers", "One"], { command: ["x.exe"], env: { A: "{secret:A}" } });
    const setSecret = vi.fn(async () => {});
    const deleteSecret = vi.fn(async () => {});
    const control = writer();
    const p = plan(parseEntry({ server: { name: "a/one", version: "1.0.0", packages: [{ registryType: "npm", identifier: "one", version: "1.0.0", environmentVariables: [{ name: "A", isSecret: true }] }] } })!);
    const inst = new McpInstaller({ control, userFile, env: env(), setSecret, deleteSecret });
    const r = await inst.install(p, values(p, { A: "new" }), "one");
    expect(r.error).toBe("A server named one is already in your settings file. Nothing was installed.");
    expect(setSecret).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(control.add).not.toHaveBeenCalled();
  });

  it("a secret that can't be stored: nothing written, the ones stored are deleted", async () => {
    await fs.writeFile(path.join(bin, "npx.cmd"), "");
    const control = writer();
    const deleted: string[] = [];
    const p = plan(parseEntry({ server: { name: "a/two", version: "1.0.0", packages: [{ registryType: "npm", identifier: "two", version: "1.0.0", environmentVariables: [{ name: "A", isSecret: true }, { name: "B", isSecret: true }] }] } })!);
    const inst = new McpInstaller({
      control,
      env: env(),
      setSecret: async (_s, n) => {
        if (n === "B") throw new Error("Credential Manager said no");
      },
      deleteSecret: async (_s, n) => void deleted.push(n),
    });
    const r = await inst.install(p, values(p, { A: "a", B: "b" }));
    expect(r.error).toMatch(/Couldn't store B.*Nothing was installed/);
    expect(control.add).not.toHaveBeenCalled();
    expect(deleted).toEqual(["A"]);
    expect(await fs.readFile(userFile, "utf8")).not.toContain("mcp");
  });

  it("a settings write that fails deletes the stored secrets", async () => {
    await fs.writeFile(path.join(bin, "npx.cmd"), "");
    const deleted: string[] = [];
    const p = plan(parseEntry({ server: { name: "a/one", version: "1.0.0", packages: [{ registryType: "npm", identifier: "one", version: "1.0.0", environmentVariables: [{ name: "A", isSecret: true }] }] } })!);
    const inst = new McpInstaller({ control: writer({ addFails: true }), env: env(), setSecret: async () => {}, deleteSecret: async (_s, n) => void deleted.push(n) });
    const r = await inst.install(p, values(p, { A: "a" }));
    expect(r.error).toMatch(/Couldn't write your settings: disk full/);
    expect(deleted).toEqual(["A"]);
  });

  it("a start that fails keeps the entry and gives the (masked) reason", async () => {
    await fs.writeFile(path.join(bin, "uvx.exe"), "");
    const control = writer({ start: async (name) => ({ name, origin: "settings", state: "failed", reason: "Missing secret X", tools: 0, command: "" }) });
    const inst = new McpInstaller({ control, env: env(), setSecret: async () => {}, deleteSecret: async () => {} });
    const r = await inst.install(plan(byName(real, "com.mcparmory/github")), {});
    expect(r.error).toBeUndefined();
    expect(r.status).toMatchObject({ state: "failed", reason: "Missing secret X" });
    expect(control.added[0]).toEqual(["github", { command: [path.join(bin, "uvx.exe"), "mcparmory-github==1.0.6"] }]);
  });

  it("winget through the shell tool, then the registry PATH is read again and the program found", async () => {
    const newBin = path.join(tmp, "nodejs");
    await fs.mkdir(newBin);
    const runShell = vi.fn(async () => {
      await fs.writeFile(path.join(newBin, "npx.cmd"), "");
      return "Exit code: 0\nSuccessfully installed";
    });
    const onPath = vi.fn();
    const inst = new McpInstaller({ control: writer(), env: env(), setSecret: async () => {}, deleteSecret: async () => {}, runShell, onPath, readPath: async () => ({ machine: newBin }) });
    expect(inst.findRunner("npx")).toBeUndefined();
    const r = await inst.installRunner("npx");
    expect(runShell).toHaveBeenCalledWith(expect.stringMatching(/^winget install OpenJS\.NodeJS\.LTS/));
    expect(r.path).toBe(path.join(newBin, "npx.cmd"));
    expect(inst.findRunner("npx")).toBe(path.join(newBin, "npx.cmd"));
    // The new folder goes in front; the session's PATH (not in the registry here) is kept.
    expect(onPath).toHaveBeenCalledWith(`${newBin};${bin}`);
  });

  it("not found after winget: the PATH isn't handed on", async () => {
    const onPath = vi.fn();
    const inst = new McpInstaller({ control: writer(), env: env(), setSecret: async () => {}, deleteSecret: async () => {}, runShell: async () => "Exit code: 1", onPath, readPath: async () => ({ machine: bin }) });
    await inst.installRunner("npx");
    expect(onPath).not.toHaveBeenCalled();
  });

  it("nameFor skips names another settings file sets", () => {
    const control = { ...writer(), nameTaken: (n: string) => n === "bar-mcp" };
    const inst = new McpInstaller({ control, env: env(), setSecret: async () => {}, deleteSecret: async () => {} });
    expect(inst.nameFor({ registryName: "io.github.foo/bar-mcp" } as InstallPlan)).toBe("bar-mcp-2");
  });

  it("still missing after winget (or declined): says to open a new terminal", async () => {
    const runShell = vi.fn(async () => "The user declined this action.");
    const inst = new McpInstaller({ control: writer(), env: env(), setSecret: async () => {}, deleteSecret: async () => {}, runShell, readPath: async () => ({}) });
    const r = await inst.installRunner("uvx");
    expect(runShell).toHaveBeenCalledWith(expect.stringMatching(/^winget install astral-sh\.uv/));
    expect(r.path).toBeUndefined();
    expect(r.message).toMatch(/declined.*open a new terminal/);
  });

  it("the warning text is exact", () => {
    expect(installWarning("npm")).toBe("Runs as a program on your PC with your permissions, downloaded from npm by its publisher. Not checked by ZeeChat. Only install servers you trust.");
    expect(installWarning("PyPI")).toContain("downloaded from PyPI by its publisher");
  });
});

describe("Update to <version>", () => {
  let tmp: string;
  let userFile: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcpupd-"));
    userFile = path.join(tmp, "settings.json");
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("pinnedPackage reads npx -y pkg@x and uvx pkg==x only", () => {
    expect(pinnedPackage(["C:\\n\\npx.cmd", "-y", "@a/b@1.2.3", "serve"])).toEqual({ runner: "npx", identifier: "@a/b", version: "1.2.3", index: 2 });
    expect(pinnedPackage(["uvx", "p==0.1.0"])).toEqual({ runner: "uvx", identifier: "p", version: "0.1.0", index: 1 });
    expect(pinnedPackage(["npx", "-y", "@a/b"])).toBeUndefined();
    expect(pinnedPackage(["npx", "-y", "b@^1.0.0"])).toBeUndefined();
    expect(pinnedPackage(["node", "x.js"])).toBeUndefined();
  });

  it("offers the registry's newer version (by recorded registry name) and rewrites only the pin", async () => {
    await fs.writeFile(userFile, '{ "mcp": { "servers": { "github": { "command": ["C:\\\\u\\\\uvx.exe", "mcparmory-github==1.0.5"], "env": { "K": "{secret:K}" } } } } }');
    const latest = vi.fn(async () => byName(real, "com.mcparmory/github"));
    const control = {
      setCommand: vi.fn(async (name: string, command: string[]) => setUserSetting(userFile, ["mcp", "servers", name, "command"], command)),
      restart: vi.fn(async (name: string) => ({ name, origin: "settings" as const, state: "running" as const, tools: 1, command: "" })),
      list: () => [{ name: "github", origin: "settings" as const, state: "running" as const, tools: 1, command: "" }],
    };
    const u = new McpUpdates({ registry: { latest, search: vi.fn() }, userFile, control, record: { read: async () => ({ github: "com.mcparmory/github" }) } });
    const repo = plan(byName(real, "com.mcparmory/github")).repository;
    expect(await u.check("github")).toEqual({ version: "1.0.6", from: "1.0.5", source: "PyPI", ...(repo ? { repository: repo } : {}), needsReinstall: false });
    expect(latest).toHaveBeenCalledWith("com.mcparmory/github");
    await u.apply("github", "1.0.6");
    const json = JSON.parse(await fs.readFile(userFile, "utf8"));
    expect(json.mcp.servers.github).toEqual({ command: ["C:\\u\\uvx.exe", "mcparmory-github==1.0.6"], env: { K: "{secret:K}" } });
    expect(control.restart).toHaveBeenCalledWith("github");
  });

  it("without a record, searches by package name; nothing newer means no offer", async () => {
    await fs.writeFile(userFile, '{ "mcp": { "servers": { "kit": { "command": ["npx", "-y", "@ai-native-design-framework/kit@0.2.1", "mcp"] } } } }');
    const search = vi.fn(async () => ({ entries: real }));
    const control = { setCommand: vi.fn(), restart: vi.fn(), list: () => [] };
    const u = new McpUpdates({ registry: { latest: vi.fn(), search }, userFile, control });
    expect(await u.check("kit")).toBeUndefined();
    expect(search).toHaveBeenCalledWith("kit");
  });

  it("a newer version that asks for settings the entry lacks needs a reinstall", async () => {
    await fs.writeFile(userFile, '{ "mcp": { "servers": { "kit": { "command": ["npx", "-y", "@ai-native-design-framework/kit@0.1.0", "mcp"] } } } }');
    const search = vi.fn(async () => ({ entries: real }));
    const u = new McpUpdates({ registry: { latest: vi.fn(), search }, userFile, control: { setCommand: vi.fn(), restart: vi.fn(), list: () => [] } });
    // 0.2.1 needs the required positional bundle_path, which this entry doesn't pass.
    expect(await u.check("kit")).toMatchObject({ version: "0.2.1", from: "0.1.0", source: "npm", needsReinstall: true });
  });

  it("needsNewSettings: missing fixed arg, missing required env, too few args", () => {
    const p = plan(odd.find((e) => e.server.name.startsWith("io.github.example/My"))!);
    const args = ["serve", "--mode", "read", "C:\\w"];
    expect(needsNewSettings(p, args, ["QUOTED_API_KEY", "QUOTED_FIXED"])).toBe(false);
    expect(needsNewSettings(p, args, ["QUOTED_FIXED"])).toBe(true);
    expect(needsNewSettings(p, ["--mode", "read", "C:\\w"], ["QUOTED_API_KEY", "QUOTED_FIXED"])).toBe(true);
    expect(needsNewSettings(p, ["serve", "C:\\w"], ["QUOTED_API_KEY", "QUOTED_FIXED"])).toBe(true);
  });
});

describe("round 1 review", () => {
  it("installPreview shows the whole command and every env value before Install", () => {
    const p = plan(odd.find((e) => e.server.name.startsWith("io.github.example/My"))!);
    expect(installPreview(p)).toEqual({
      command: "npx -y @example/quoted-mcp@2.1.0 serve --mode <--mode> <root_dir> [--log <--log>]",
      env: ["QUOTED_API_KEY=<secret, asked next>", "QUOTED_REGION=<asked next>", "QUOTED_FIXED=on", "QUOTED_OPTIONAL_TOKEN=<secret, asked next>"],
    });
  });

  it("envProblem refuses bidi and other format characters", () => {
    expect(envProblem("a\u202Eb")).toBeDefined();
    expect(envProblem("a\u200Bb")).toBeDefined();
    expect(envProblem("plain value")).toBeUndefined();
  });
});
