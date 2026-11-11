import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { SettingsSource } from "../settings/load";
import { DEFAULTS, type ZSettings } from "../settings/schema";
import { mergeSettings } from "../settings/merge";
import { ConfigView, renderConfig } from "./ConfigView";
import { plain } from "./lines";
import { tick } from "./testkit";

const src = (scope: SettingsSource["scope"], p: string, settings: ZSettings): SettingsSource => ({ scope, path: p, raw: settings, settings, trusted: true, fileDigests: {} });

describe("renderConfig", () => {
  it("config view masks secrets", () => {
    const global = src("global", "C:\\data\\cli\\zeechat-terminal-settings.json", {
      providers: { A: { kind: "openai", api_key: "zz-literal-key", headers: { H: "hv-12" }, models: ["m"] } },
      shell: { env: { CI: "envval-1" } },
      mcp: { servers: { s: { command: ["x"], env: { TOKEN: "tok" } } } },
    });
    const settings = mergeSettings([DEFAULTS, global.settings]);
    // Secrets masked by field, even with no known secret values.
    const text = renderConfig(settings, [global], new Set()).map(plain).join("\n");
    for (const s of ["zz-literal-key", "hv-12", "envval-1", '"tok"']) expect(text).not.toContain(s);
    expect(text).toContain('"api_key": "••••"');
    expect(text).toContain('"H": "••••"');
    expect(text).toContain('"CI": "••••"');
    expect(text).toContain('"TOKEN": "••••"');
    // Arrays (or objects) inside a secret field are masked item by item.
    const arrays = renderConfig(
      { shell: { env: { LIST: ["arr-secret-1", "arr-secret-2"] as unknown as string } }, providers: { B: { kind: "openai", api_key: ["k-in-array"] as unknown as string, headers: { X: { deep: "deep-secret" } as unknown as string }, models: [] } } },
      [],
      new Set(),
    )
      .map(plain)
      .join("\n");
    for (const s of ["arr-secret-1", "arr-secret-2", "k-in-array", "deep-secret"]) expect(arrays).not.toContain(s);
    // ...and every known secret value anywhere else.
    const other = renderConfig({ model: "p/known-secret-1" }, [], new Set(["known-secret-1"])).map(plain).join("\n");
    expect(other).toContain('"model": "p/••••"');
  });

  it("names each top-level key's source file", () => {
    const global = src("global", "C:\\g.json", { theme: "ocean", tui: { mouse: false } });
    const project = src("project", "C:\\p\\zeechat-terminal-settings.json", { model: "a/b", tui: { scroll_speed: 5 }, permissions: { shell: { "npm test": "allow" } } });
    const settings = mergeSettings([DEFAULTS, global.settings, project.settings]);
    const lines = renderConfig(settings, [global, project], new Set()).map((l) => plain(l).trimEnd());
    const text = lines.join("\n");
    expect(text).toContain('// global: C:\\g.json\n"theme": "ocean",');
    expect(text).toContain("// project: C:\\p\\zeechat-terminal-settings.json\n\"model\": \"a/b\",");
    // An object merged from several files names each, one per line (a long path never hides the next).
    expect(text).toContain("// global: C:\\g.json\n// project: C:\\p\\zeechat-terminal-settings.json\n\"tui\": {");
    expect(text).toContain('// built-in default\n"snapshots": true,');
    // Permissions are listed per file (they are never merged).
    expect(text).toContain('// project: C:\\p\\zeechat-terminal-settings.json\n"model": "a/b",\n"permissions": {\n  "shell": {\n    "npm test": "allow"\n  }\n}');
  });

  it("a value set in both files names only the file it comes from", () => {
    const global = src("global", "C:\\g.json", { theme: "forest", disabled_providers: ["a"] });
    const project = src("project", "C:\\p\\zeechat-terminal-settings.json", { theme: "ocean", disabled_providers: ["b"] });
    const settings = mergeSettings([DEFAULTS, global.settings, project.settings]);
    const text = renderConfig(settings, [global, project], new Set()).map((l) => plain(l).trimEnd()).join("\n");
    expect(text).toContain('// project: C:\\p\\zeechat-terminal-settings.json\n"theme": "ocean",');
    expect(text).not.toContain("// global: C:\\g.json\n");
  });

  it("instructions from every file are listed under each file (all of them load)", () => {
    const global = src("global", "C:\\g.json", { instructions: ["a.md"] });
    const project = src("project", "C:\\p\\zeechat-terminal-settings.json", { instructions: ["b.md"] });
    const settings = mergeSettings([DEFAULTS, global.settings, project.settings]);
    const text = renderConfig(settings, [global, project], new Set()).map((l) => plain(l).trimEnd()).join("\n");
    expect(text).toContain('// global: C:\\g.json\n"instructions": [\n  "a.md"\n]');
    expect(text).toContain('// project: C:\\p\\zeechat-terminal-settings.json\n"instructions": [\n  "b.md"\n]');
  });
});

describe("ConfigView", () => {
  it("e, p and r run their actions; Esc closes", async () => {
    const onAction = vi.fn(async (a: string) => `did ${a}`);
    const onClose = vi.fn();
    const lines = renderConfig({ theme: "scarlet" }, [], new Set());
    const { stdin, lastFrame } = render(<ConfigView lines={lines} width={70} maxRows={6} onAction={onAction} onClose={onClose} />);
    await tick(10);
    expect(lastFrame()).toContain("e edit global · p edit project · r reload · Esc close");
    for (const k of ["e", "p", "r"]) {
      stdin.write(k);
      await tick(10);
    }
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(["global", "project", "reload"]);
    expect(lastFrame()).toContain("did reload");
    stdin.write("\x1b");
    await tick(10);
    expect(onClose).toHaveBeenCalled();
  });
});
