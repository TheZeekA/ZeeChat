import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadThemes, parseTheme } from "./load";

let tmp: string;
let folder: string;
let dataDir: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-themes-")));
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

const globalDir = () => path.join(dataDir, "cli", "themes");
const projectDir = () => path.join(folder, ".zeechat", "themes");

describe("loadThemes", () => {
  it("custom theme loaded, invalid one warned", async () => {
    await put(path.join(globalDir(), "mine.json"), JSON.stringify({ roles: { accent: "#00FF88", error: { dark: "brightRed", light: "red" }, text: "none" } }));
    await put(path.join(projectDir(), "team.json"), JSON.stringify({ name: "team-look", roles: { accent: "magenta" } }));
    await put(path.join(projectDir(), "bad.json"), JSON.stringify({ roles: { accent: "rgb(1,2,3)" } }));
    await put(path.join(projectDir(), "broken.json"), "{ not json");
    const { themes, warnings } = await loadThemes({ dataDir, folder });
    const names = themes.map((t) => t.name);
    expect(names.slice(0, 8)).toEqual(["scarlet", "ember", "ocean", "forest", "graphite", "paper", "high-contrast", "terminal"]);
    expect(names).toContain("mine");
    expect(names).toContain("team-look");
    expect(names).not.toContain("bad");
    expect(names).not.toContain("broken");
    const mine = themes.find((t) => t.name === "mine")!;
    expect(mine.roles.accent).toBe("#00FF88");
    expect(mine.roles.error).toEqual({ dark: "brightRed", light: "red" });
    // Roles a custom theme leaves out come from scarlet.
    expect(mine.roles.warning).toEqual(themes[0].roles.warning);
    expect(warnings).toHaveLength(2);
    expect(warnings.find((w) => w.includes("bad.json"))).toMatch(/accent/);
    expect(warnings.find((w) => w.includes("broken.json"))).toBeDefined();
  });

  it("no theme folders: just the built-ins, no warnings", async () => {
    const { themes, warnings } = await loadThemes({ dataDir, folder });
    expect(themes).toHaveLength(8);
    expect(warnings).toEqual([]);
  });

  it("a project theme never follows a link out of the project folder", async () => {
    const outside = path.join(tmp, "outside");
    await put(path.join(outside, "evil.json"), JSON.stringify({ roles: { accent: "red" } }));
    await fs.mkdir(path.join(folder, ".zeechat"), { recursive: true });
    await fs.symlink(outside, projectDir(), "junction");
    const { themes, warnings } = await loadThemes({ dataDir, folder });
    expect(themes.map((t) => t.name)).not.toContain("evil");
    expect(warnings.join("\n")).toMatch(/outside the project folder/);
  });

  it("a theme can't take a built-in's name or another's", async () => {
    await put(path.join(globalDir(), "x.json"), JSON.stringify({ name: "scarlet", roles: { accent: "blue" } }));
    await put(path.join(globalDir(), "dup.json"), JSON.stringify({ roles: { accent: "blue" } }));
    await put(path.join(projectDir(), "dup.json"), JSON.stringify({ roles: { accent: "green" } }));
    const { themes, warnings } = await loadThemes({ dataDir, folder });
    expect(themes.find((t) => t.name === "scarlet")!.roles.accent).toBe("#FF1744");
    expect(themes.find((t) => t.name === "dup")!.roles.accent).toBe("blue");
    expect(warnings).toHaveLength(2);
  });
});

describe("parseTheme", () => {
  it("unknown roles warned and ignored", () => {
    const r = parseTheme(JSON.stringify({ roles: { accent: "cyan", sparkle: "#FFFFFF" } }), "t");
    expect(r.theme?.roles.accent).toBe("cyan");
    expect(r.warnings.join()).toMatch(/sparkle/);
  });

  it("rejects bad values strictly", () => {
    for (const bad of [
      { roles: { accent: "#FFF" } },
      { roles: { accent: 3 } },
      { roles: { accent: { dark: "red" } } },
      { roles: { accent: { dark: "red", light: "red", extra: "red" } } },
      { roles: { accent: "Red" } },
      { roles: [] },
      { name: "a b\u001b[31m", roles: {} },
      [],
    ]) {
      expect(parseTheme(JSON.stringify(bad), "t").theme, JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("warnings never carry control characters from the file", () => {
    const r = parseTheme(JSON.stringify({ roles: { "\u001b[31mx": "red" } }), "t");
    expect(r.warnings.join()).not.toContain("\u001b");
  });
});
