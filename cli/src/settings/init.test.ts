import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { configInit, configPathLines, schemaPathFor, schemaUrl, starterSettings } from "./init";
import { Settings } from "./schema";

let dir: string;
let dataDir: string;
let folder: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-init-"));
  dataDir = path.join(dir, "data");
  folder = path.join(dir, "proj");
  await fs.mkdir(path.join(folder, ".git"), { recursive: true });
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const SCHEMA = "C:\\Program Files\\ZeeChat\\cli\\zeechat-terminal-settings.schema.json";

describe("starterSettings", () => {
  it("starter file parses and validates against the schema", () => {
    for (const scope of ["global", "project"] as const) {
      const text = starterSettings(SCHEMA, scope);
      const errors: ParseError[] = [];
      const data = parse(text, errors, { allowTrailingComma: true });
      expect(errors).toEqual([]);
      expect(Settings.safeParse(data).success).toBe(true);
      expect(data.$schema).toBe("file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json");
      // Commented examples of the main keys.
      for (const key of ['"model"', '"permissions"', '"commands"', '"theme"', '"tui"']) expect(text).toContain(`// ${key}`);
      // The examples parse and validate once uncommented.
      const open = text.replace(/^(\s*)\/\/ (\s*["}\]])/gm, "$1$2");
      const e2: ParseError[] = [];
      const full = parse(open, e2, { allowTrailingComma: true });
      expect(e2).toEqual([]);
      const r = Settings.safeParse(full);
      expect(r.success).toBe(true);
      expect(Object.keys(full)).toEqual(expect.arrayContaining(["model", "permissions", "commands", "theme", "tui"]));
    }
  });

  it("the schema sits next to the exe in the SEA; in dev, under cli/schema", () => {
    expect(schemaPathFor("C:\\Program Files\\ZeeChat\\cli\\zeechat.exe", "C:\\x\\y.cjs")).toBe(SCHEMA);
    expect(schemaPathFor("C:\\Program Files\\nodejs\\node.exe", "G:\\ZeeChat\\cli\\dist\\dev\\zeechat.cjs")).toBe(
      "G:\\ZeeChat\\cli\\schema\\zeechat-terminal-settings.schema.json",
    );
    expect(schemaUrl("G:\\a b\\s.json")).toBe("file:///G:/a%20b/s.json");
  });
});

describe("zeechat config", () => {
  it("config init writes the global file, then refuses to overwrite", async () => {
    const first = await configInit({ dataDir, folder, project: false, schemaPath: SCHEMA });
    const global = path.join(dataDir, "cli", "zeechat-terminal-settings.json");
    expect(first).toEqual({ created: true, path: global });
    const text = await fs.readFile(global, "utf8");
    expect(text).toBe(starterSettings(SCHEMA, "global"));
    await fs.writeFile(global, "{ // mine\n}\n");
    const again = await configInit({ dataDir, folder, project: false, schemaPath: SCHEMA });
    expect(again).toEqual({ created: false, path: global });
    expect(await fs.readFile(global, "utf8")).toBe("{ // mine\n}\n");
  });

  it("config init --project writes ./zeechat-terminal-settings.json and refuses to overwrite", async () => {
    const r = await configInit({ dataDir, folder, project: true, schemaPath: SCHEMA });
    expect(r).toEqual({ created: true, path: path.join(folder, "zeechat-terminal-settings.json") });
    expect(await fs.readFile(r.path, "utf8")).toBe(starterSettings(SCHEMA, "project"));
    expect((await configInit({ dataDir, folder, project: true, schemaPath: SCHEMA })).created).toBe(false);
  });

  it("config path lists sources", async () => {
    const global = path.join(dataDir, "cli", "zeechat-terminal-settings.json");
    expect(await configPathLines({ dataDir, folder })).toEqual([`global   (none; zeechat config init creates ${global})`, "project  (none)"]);
    await fs.mkdir(path.dirname(global), { recursive: true });
    await fs.writeFile(global, "{}");
    await fs.mkdir(path.join(folder, ".zeechat"), { recursive: true });
    await fs.writeFile(path.join(folder, ".zeechat", "settings.json"), "{}");
    const sub = path.join(folder, "src");
    await fs.mkdir(sub);
    expect(await configPathLines({ dataDir, folder: sub })).toEqual([`global   ${global}`, `project  ${path.join(folder, ".zeechat", "settings.json")}`]);
    // --config replaces the project file.
    const other = path.join(dir, "other.json");
    await fs.writeFile(other, "{}");
    expect(await configPathLines({ dataDir, folder: sub, configPath: other })).toEqual([`global   ${global}`, `project  ${other} (--config)`]);
    expect((await configPathLines({ dataDir, folder: sub, configPath: path.join(dir, "missing.json") }))[1]).toBe(
      `project  (none; --config file not found: ${path.join(dir, "missing.json")})`,
    );
  });
});
