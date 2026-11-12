import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { skillToggler } from "./control";
import { createSkillTool } from "./tool";
import type { SkillSourceOptions } from "./load";

let root: string;
let userFile: string;
let userDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zc-sktog-"));
  userFile = path.join(root, "settings.jsonc");
  userDir = path.join(root, "skills");
  fs.mkdirSync(path.join(userDir, "pdf"), { recursive: true });
  fs.writeFileSync(path.join(userDir, "pdf", "SKILL.md"), "---\nname: pdf\ndescription: PDFs\n---\nSteps.\n");
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("skillToggler", () => {
  it("writes skills.disabled in the user's file (comments kept) and takes it in memory: the skill tool refuses at once", async () => {
    fs.writeFileSync(userFile, '{\r\n  // my theme\r\n  "theme": "dark"\r\n}\r\n');
    // The in-memory settings, as main.tsx holds them.
    let settings: { skills?: { disabled?: string[] } } = {};
    const source: SkillSourceOptions = { userDir, disabled: () => settings.skills?.disabled };
    const tool = createSkillTool(source);
    expect(await tool.run({ name: "pdf" }, {} as never)).toContain("Skill: pdf");

    const toggle = skillToggler({ userFile, onChange: (list) => (settings = { ...settings, skills: { ...(list ? { disabled: list } : {}) } }) });
    await toggle("pdf", false);
    const text = fs.readFileSync(userFile, "utf8");
    expect(text).toContain("// my theme");
    expect(text).toContain("\r\n");
    expect(JSON.parse(text.replace(/\/\/.*$/gm, ""))).toEqual({ theme: "dark", skills: { disabled: ["pdf"] } });
    expect(settings.skills?.disabled).toEqual(["pdf"]);
    expect(await tool.run({ name: "pdf" }, {} as never)).toMatch(/turned off/);

    // Turning it off twice keeps one entry; on again removes it (case-insensitive) and the empty key.
    await toggle("PDF", false);
    expect(settings.skills?.disabled).toEqual(["PDF"]);
    await toggle("pdf", true);
    expect(settings.skills?.disabled).toBeUndefined();
    expect(fs.readFileSync(userFile, "utf8")).not.toContain("disabled");
    expect(await tool.run({ name: "pdf" }, {} as never)).toContain("Skill: pdf");
  });

  it("keeps the user's other disabled skills and creates the file when missing", async () => {
    let got: string[] | undefined;
    const toggle = skillToggler({ userFile, onChange: (l) => (got = l) });
    await toggle("a", false);
    await toggle("b", false);
    expect(got).toEqual(["a", "b"]);
    await toggle("a", true);
    expect(got).toEqual(["b"]);
    expect(fs.readFileSync(userFile, "utf8")).toContain('"b"');
  });

  it("writes your file even when a project file lists the skill; turning it on then says it is still off there", async () => {
    let got: string[] | undefined;
    const elsewhere = (n: string) => (n.toLowerCase() === "pdf" ? "G:\\p\\zeechat.jsonc" : undefined);
    const toggle = skillToggler({ userFile, disabledElsewhere: elsewhere, onChange: (l) => (got = l) });
    expect(await toggle("pdf", false)).toBeUndefined();
    expect(got).toEqual(["pdf"]);
    expect(await toggle("pdf", true)).toBe("still turned off by G:\\p\\zeechat.jsonc");
    expect(got).toBeUndefined();
    expect(fs.readFileSync(userFile, "utf8")).not.toContain("disabled");
    expect(await toggle("other", true)).toBeUndefined();
  });

  it("a broken settings file is left alone and the error says where", async () => {
    fs.writeFileSync(userFile, '{ "theme": ');
    let called = false;
    const toggle = skillToggler({ userFile, onChange: () => (called = true) });
    await expect(toggle("pdf", false)).rejects.toThrow(/settings\.jsonc:1/);
    expect(called).toBe(false);
    expect(fs.readFileSync(userFile, "utf8")).toBe('{ "theme": ');
  });
});
