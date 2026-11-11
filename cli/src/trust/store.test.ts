import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RiskyPart } from "./risky";
import { TrustStore } from "./store";

let tmp: string;
let file: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-trust-"));
  file = path.join(tmp, "data", "cli", "trust.json");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const allow: RiskyPart = { kind: "allow-rule", label: 'permissions: shell allow "npm test*"', key: "permissions.shell:npm test*" };
const mcp: RiskyPart = { kind: "mcp-server", label: 'MCP server "playwright": npx @playwright/mcp@latest', key: "mcp.servers.playwright#abc" };

describe("TrustStore", () => {
  it("unknown folder is untrusted; trust persists per lower-case folder", async () => {
    const a = new TrustStore(file);
    await a.load();
    expect(a.status("C:\\Proj", [allow])).toBe("untrusted");
    await a.trust("C:\\Proj", [allow]);

    const b = new TrustStore(file);
    await b.load();
    expect(b.status("c:\\PROJ\\", [allow])).toBe("trusted");
    expect(b.status("C:\\Other", [allow])).toBe("untrusted");
    expect(b.has("c:\\PROJ\\")).toBe(true);
    expect(b.has("C:\\Other")).toBe(false);

    const raw = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, { hash: string; parts: RiskyPart[] }>;
    const entry = raw[path.resolve("C:\\Proj").toLowerCase()];
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.parts).toEqual([allow]);
    expect(await fs.readdir(path.dirname(file))).toEqual(["trust.json"]);
  });

  it("changed risky parts re-prompt", async () => {
    const s = new TrustStore(file);
    await s.load();
    await s.trust("C:\\Proj", [allow]);
    expect(s.status("C:\\Proj", [allow])).toBe("trusted");
    expect(s.changedSince("C:\\Proj", [allow])).toEqual([]);

    // The project file gains an MCP server.
    expect(s.status("C:\\Proj", [allow, mcp])).toBe("changed");
    expect(s.changedSince("C:\\Proj", [allow, mcp])).toEqual([mcp]);

    // A changed label (same key) is a change too.
    const wider = { ...allow, label: 'permissions: shell allow "npm *"' };
    expect(s.status("C:\\Proj", [wider])).toBe("changed");
    expect(s.changedSince("C:\\Proj", [wider])).toEqual([wider]);

    // Trusting again records the new set.
    await s.trust("C:\\Proj", [allow, mcp]);
    expect(s.status("C:\\Proj", [mcp, allow])).toBe("trusted");
  });

  it("removing a trusted part does not re-prompt", async () => {
    const s = new TrustStore(file);
    await s.load();
    await s.trust("C:\\Proj", [allow, mcp]);
    expect(s.status("C:\\Proj", [mcp])).toBe("trusted");
  });

  it("trusting re-reads the file first, so folders trusted elsewhere meanwhile are kept", async () => {
    const a = new TrustStore(file);
    const b = new TrustStore(file);
    await a.load();
    await b.load();
    await a.trust("C:\\One", [allow]);
    await b.trust("C:\\Two", [mcp]);
    const c = new TrustStore(file);
    await c.load();
    expect(c.status("C:\\One", [allow])).toBe("trusted");
    expect(c.status("C:\\Two", [mcp])).toBe("trusted");
  });

  it("no risky parts is always trusted", async () => {
    const s = new TrustStore(file);
    await s.load();
    expect(s.status("C:\\Proj", [])).toBe("trusted");
  });

  it("a corrupt file is renamed to .bad and treated as empty", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ nope", "utf8");
    const s = new TrustStore(file);
    await s.load();
    expect(s.status("C:\\Proj", [allow])).toBe("untrusted");
    expect(await fs.readFile(file + ".bad", "utf8")).toBe("{ nope");
  });

  it("entries without a usable hash or parts are ignored", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ [path.resolve("C:\\Proj").toLowerCase()]: { hash: 5 } }), "utf8");
    const s = new TrustStore(file);
    await s.load();
    expect(s.status("C:\\Proj", [allow])).toBe("untrusted");
  });

  it("knows a trusted folder and its subfolders", async () => {
    const s = new TrustStore(file);
    await s.load();
    expect(s.knows("C:\\Work\\Proj")).toBe(false);
    await s.trust("C:\\Work\\Proj", []);
    expect(s.knows("C:\\Work\\Proj")).toBe(true);
    expect(s.knows("c:\\work\\proj\\src\\deep")).toBe(true);
    // Whole path segments: C:\Work\Proj does not cover C:\Work\Proj2.
    expect(s.knows("C:\\Work\\Proj2")).toBe(false);
    expect(s.knows("C:\\Work")).toBe(false);
    const again = new TrustStore(file);
    await again.load();
    expect(again.knows("C:\\Work\\Proj\\x")).toBe(true);
  });

  it("a record for the home folder or a drive root covers only itself", async () => {
    const s = new TrustStore(file);
    await s.load();
    await s.trust("C:\\Users\\me", []);
    await s.trust("D:\\", []);
    expect(s.knows("C:\\Users\\me", "C:\\Users\\me")).toBe(true);
    expect(s.knows("C:\\Users\\me\\proj", "C:\\Users\\me")).toBe(false);
    expect(s.knows("c:\\users\\ME", "C:\\Users\\me")).toBe(true);
    expect(s.knows("D:\\")).toBe(true);
    expect(s.knows("D:\\proj")).toBe(false);
  });
});
