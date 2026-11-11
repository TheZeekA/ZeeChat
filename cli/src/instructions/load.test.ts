import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsSource } from "../settings/load";
import type { ZSettings } from "../settings/schema";
import { TRUNCATED, loadInstructions } from "./load";

let tmp: string;
let data: string;
let root: string;
let sub: string;

const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const src = (scope: SettingsSource["scope"], file: string, instructions: string[], trusted = true): SettingsSource =>
  ({ scope, path: file, raw: {}, settings: { instructions } as ZSettings, trusted }) as SettingsSource;
const run = (folder: string, sources: SettingsSource[] = []) =>
  loadInstructions({ folder, dataDir: data, settings: {} as ZSettings, sources });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zc-instr-")));
  data = path.join(tmp, "data");
  root = path.join(tmp, "repo");
  sub = path.join(root, "pkg", "app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("loadInstructions", () => {
  it("order: global, root, subfolder; AGENTS before ZEECHAT", async () => {
    put(path.join(data, "cli", "AGENTS.md"), "G");
    put(path.join(root, "ZEECHAT.md"), "RZ");
    put(path.join(root, "AGENTS.md"), "RA");
    put(path.join(sub, "AGENTS.md"), "SA");
    const r = await run(sub);
    expect(r.files).toEqual([
      path.join(data, "cli", "AGENTS.md"),
      path.join(root, "AGENTS.md"),
      path.join(root, "ZEECHAT.md"),
      path.join(sub, "AGENTS.md"),
    ]);
    expect(r.text.indexOf("G")).toBeLessThan(r.text.indexOf("RA"));
    expect(r.text).toContain("## AGENTS.md\n\nRA");
    expect(r.text).toContain(`## ${path.join("pkg", "app", "AGENTS.md")}\n\nSA`);
  });

  it("CLAUDE.md only when neither exists in that folder", async () => {
    put(path.join(root, "CLAUDE.md"), "C-root");
    put(path.join(root, "AGENTS.md"), "A-root");
    put(path.join(sub, "CLAUDE.md"), "C-sub");
    const r = await run(sub);
    expect(r.text).not.toContain("C-root");
    expect(r.text).toContain("C-sub");
  });

  it("without a git root only the start folder is read", async () => {
    fs.rmSync(path.join(root, ".git"), { recursive: true });
    put(path.join(root, "AGENTS.md"), "RA");
    put(path.join(sub, "AGENTS.md"), "SA");
    const r = await run(sub);
    expect(r.text).not.toContain("RA");
    expect(r.text).toContain("SA");
  });

  it("instructions globs relative to their settings file", async () => {
    put(path.join(root, "docs", "a.md"), "DOC-A");
    put(path.join(root, "docs", "b.md"), "DOC-B");
    put(path.join(root, "docs", "c.txt"), "NOPE");
    put(path.join(data, "cli", "rules", "g.md"), "GLOBAL-RULE");
    const r = await run(root, [
      src("global", path.join(data, "cli", "zeechat-terminal-settings.json"), ["rules/*.md"]),
      src("project", path.join(root, ".zeechat", "settings.json"), ["docs/*.md"]),
    ]);
    expect(r.text).toContain("DOC-A");
    expect(r.text).toContain("DOC-B");
    expect(r.text).toContain("GLOBAL-RULE");
    expect(r.text).not.toContain("NOPE");
  });

  it("an untrusted project may not point outside its folder", async () => {
    put(path.join(tmp, "outside.md"), "OUT");
    const file = path.join(root, ".zeechat", "settings.json");
    const bad = await run(root, [src("project", file, ["../outside.md"], false)]);
    expect(bad.text).not.toContain("OUT");
    expect(bad.warnings.join("\n")).toMatch(/outside/);
    const ok = await run(root, [src("project", file, ["../outside.md"], true)]);
    expect(ok.text).toContain("OUT");
  });

  it("url skipped with warning", async () => {
    const r = await run(root, [src("global", path.join(data, "cli", "s.json"), ["https://example.com/x.md"])]);
    expect(r.warnings).toContain("instructions: URLs are not loaded yet (https://example.com/x.md)");
    expect(r.files).toEqual([]);
  });

  it("strips a BOM and normalises CRLF", async () => {
    put(path.join(root, "AGENTS.md"), "﻿line1\r\nline2\r\n");
    const r = await run(root);
    expect(r.text).toBe("## AGENTS.md\n\nline1\nline2\n");
  });

  it("skips a file over 256 KB with a warning", async () => {
    put(path.join(root, "AGENTS.md"), "x".repeat(257 * 1024));
    put(path.join(root, "ZEECHAT.md"), "small");
    const r = await run(root);
    expect(r.files).toEqual([path.join(root, "ZEECHAT.md")]);
    expect(r.warnings.join("\n")).toMatch(/AGENTS\.md.*256 KB/);
  });

  it("32 KB cap with marker", async () => {
    put(path.join(root, "AGENTS.md"), "a".repeat(40 * 1024));
    const r = await run(root);
    expect(r.text.endsWith("[instructions truncated at 32 KB]")).toBe(true);
    expect(Buffer.byteLength(r.text.replace("\n\n[instructions truncated at 32 KB]", ""))).toBeLessThanOrEqual(32768);
    expect(r.warnings.join("\n")).toMatch(/32 KB/);
  });

  it("an untrusted project's junction out of the folder is refused (literal and glob)", async () => {
    const outside = path.join(tmp, "outside");
    put(path.join(outside, "secret.md"), "SECRET");
    fs.symlinkSync(outside, path.join(root, "link"), "junction");
    const file = path.join(root, ".zeechat", "settings.json");
    for (const entry of ["link/secret.md", "link/*.md"]) {
      const r = await run(root, [src("project", file, [entry], false)]);
      expect(r.text).not.toContain("SECRET");
      expect(r.warnings.join("\n")).toMatch(/outside/);
    }
    const ok = await run(root, [src("project", file, ["link/*.md"], true)]);
    expect(ok.text).toContain("SECRET");
  });

  it("an untrusted absolute or .. glob is refused without walking", async () => {
    const file = path.join(root, ".zeechat", "settings.json");
    const spy = vi.spyOn(fs, "readdirSync");
    try {
      for (const entry of [path.join(tmp, "**", "*.md"), "../**/*.md"]) {
        const r = await run(root, [src("project", file, [entry], false)]);
        expect(r.warnings.join("\n")).toMatch(/outside/);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("a multibyte character straddling the cap is dropped whole and the total stays within 32 KB", async () => {
    put(path.join(root, "AGENTS.md"), "é".repeat(20000));
    const r = await run(root);
    expect(r.text).not.toContain("�");
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(32768);
    expect(r.text.endsWith(TRUNCATED)).toBe(true);
  });

  it("glob matches come in a deterministic sorted order", async () => {
    for (const n of ["c", "a", "b"]) put(path.join(root, "docs", `${n}.md`), n.toUpperCase());
    const r = await run(root, [src("project", path.join(root, ".zeechat", "settings.json"), ["docs/*.md"])]);
    expect(r.files.map((f) => path.basename(f))).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("a file named ..notes.md keeps its relative label", async () => {
    put(path.join(root, "..notes.md"), "N");
    const r = await run(root, [src("project", path.join(root, ".zeechat", "settings.json"), ["..notes.md"])]);
    expect(r.text).toContain("## ..notes.md\n\nN");
  });


  it("empty when there is nothing", async () => {
    const r = await run(root);
    expect(r).toEqual({ text: "", files: [], warnings: [] });
  });
});
