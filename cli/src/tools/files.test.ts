import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Tool, ToolContext } from "../../../src/engine/tools/types";
import type { Decision, PermissionGate } from "../permissions/types";
import { createFileTools, type FileToolDeps } from "./files";
import { Gate } from "../permissions/gate";
import { PermissionStore } from "../permissions/store";
import { globLiteral } from "./grep";
import { outputCaps } from "./common";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-files-")));
  root = path.join(tmp, "proj");
  outside = path.join(tmp, "elsewhere");
  await fs.mkdir(root);
  await fs.mkdir(outside);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

interface FakeGate extends PermissionGate {
  calls: Array<{ kind: string; a: string; b?: unknown }>;
}

function fakeGate(answer: Decision = { kind: "allow" }): FakeGate {
  const calls: FakeGate["calls"] = [];
  return {
    calls,
    async askEdit(p, diff) {
      calls.push({ kind: "edit", a: p, b: diff });
      return answer;
    },
    async askShell(c) {
      calls.push({ kind: "shell", a: c });
      return answer;
    },
    async askOutside(tool, p) {
      calls.push({ kind: "outside", a: tool, b: p });
      return answer;
    },
    async askMcp(tool, args) {
      calls.push({ kind: "mcp", a: tool, b: args });
      return answer;
    },
  };
}

type Invoke = FileToolDeps["host"]["invoke"];
const noHost: Invoke = () => Promise.reject({ kind: "io", message: "no host in this test" });

function tools(gate: PermissionGate = fakeGate(), invoke: Invoke = noHost) {
  const list = createFileTools({ root, host: { invoke }, permissions: gate });
  const byName = Object.fromEntries(list.map((t) => [t.definition.name, t])) as Record<string, Tool>;
  const ctx = {} as ToolContext;
  return {
    list,
    run: (name: string, args: Record<string, unknown>) => byName[name].run(args, ctx),
  };
}

const put = async (rel: string, bytes: Buffer | string) => {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, bytes);
  return p;
};
const bytes = async (rel: string) => fs.readFile(path.join(root, rel), "latin1");

it("creates the six tools", () => {
  expect(tools().list.map((t) => t.definition.name)).toEqual(["read", "list", "glob", "grep", "edit", "write"]);
});

describe("edit", () => {
  it("edit preserves untouched line endings in a mixed file", async () => {
    await put("m.txt", "a\r\nb\nc\r\nd\n");
    const out = await tools().run("edit", { path: "m.txt", old_string: "b", new_string: "B" });
    expect(out).not.toMatch(/^Error/);
    expect(await bytes("m.txt")).toBe("a\r\nB\nc\r\nd\n");
  });

  it("only the replaced region changes when the replacement spans lines in a mixed file", async () => {
    await put("m.txt", "a\r\nb\nc\r\nd\n");
    await tools().run("edit", { path: "m.txt", old_string: "c\r\nd", new_string: "C\nD\nE" });
    expect(await bytes("m.txt")).toBe("a\r\nb\nC\r\nD\r\nE\n");
  });

  it("edit matches LF old_string against a CRLF file", async () => {
    await put("c.txt", "one\r\ntwo\r\nthree\r\n");
    const out = await tools().run("edit", { path: "c.txt", old_string: "one\ntwo\n", new_string: "1\n2\n2.5\n" });
    expect(out).not.toMatch(/^Error/);
    expect(await bytes("c.txt")).toBe("1\r\n2\r\n2.5\r\nthree\r\n");
  });

  it("edit rejects ambiguous match", async () => {
    await put("d.txt", "x = 1\nx = 1\n");
    const out = await tools().run("edit", { path: "d.txt", old_string: "x = 1", new_string: "x = 2" });
    expect(out).toBe("Error: old_string matches 2 places; add context or set replace_all");
    expect(await bytes("d.txt")).toBe("x = 1\nx = 1\n");
  });

  it("edit replace_all", async () => {
    await put("d.txt", "x = 1\r\ny\nx = 1\n");
    const out = await tools().run("edit", { path: "d.txt", old_string: "x = 1", new_string: "x = 2", replace_all: true });
    expect(out).not.toMatch(/^Error/);
    expect(await bytes("d.txt")).toBe("x = 2\r\ny\nx = 2\n");
  });

  it("edit missing string", async () => {
    await put("d.txt", "hello\n");
    expect(await tools().run("edit", { path: "d.txt", old_string: "bye", new_string: "x" })).toBe(
      "Error: old_string not found",
    );
  });

  it("keeps a BOM and asks with a unified diff, returning a +/- summary", async () => {
    await put("b.txt", Buffer.from("﻿a\nb\n", "utf8"));
    const gate = fakeGate();
    const out = await tools(gate).run("edit", { path: "b.txt", old_string: "b\n", new_string: "B\nC\n" });
    expect(out).toContain("+2 −1 lines");
    expect(gate.calls).toHaveLength(1);
    expect(gate.calls[0].kind).toBe("edit");
    expect(gate.calls[0].b).toContain("-b");
    expect(gate.calls[0].b).toContain("+B");
    expect([...(await fs.readFile(path.join(root, "b.txt")))].slice(0, 3)).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("denied edit leaves the file untouched and returns the denial text", async () => {
    await put("d.txt", "hello\r\n");
    const out = await tools(fakeGate({ kind: "deny", reason: "wrong file" })).run("edit", {
      path: "d.txt",
      old_string: "hello",
      new_string: "bye",
    });
    expect(out).toBe("The user declined this action. Reason: wrong file");
    expect(await bytes("d.txt")).toBe("hello\r\n");
    const plain = await tools(fakeGate({ kind: "deny" })).run("edit", { path: "d.txt", old_string: "hello", new_string: "x" });
    expect(plain).toBe("The user declined this action.");
  });

  it("refuses a binary file and a missing file with Error strings", async () => {
    await put("x.bin", Buffer.from([1, 0, 2]));
    expect(await tools().run("edit", { path: "x.bin", old_string: "a", new_string: "b" })).toMatch(/^Error: .*binary/);
    expect(await tools().run("edit", { path: "nope.txt", old_string: "a", new_string: "b" })).toMatch(/^Error: /);
  });

  it("asks before editing a file outside the folder", async () => {
    await fs.writeFile(path.join(outside, "o.txt"), "a\n");
    const gate = fakeGate({ kind: "deny" });
    const out = await tools(gate).run("edit", { path: "..\\elsewhere\\o.txt", old_string: "a", new_string: "b" });
    expect(out).toBe("The user declined this action.");
    expect(gate.calls[0]).toMatchObject({ kind: "outside", a: "edit" });
    expect(await fs.readFile(path.join(outside, "o.txt"), "utf8")).toBe("a\n");
  });
});

describe("edit while the file changes", () => {
  it("does not overwrite a file changed while the prompt was open", async () => {
    await put("e.txt", "alpha\nbeta\n");
    const out = await tools(changingGate("e.txt", "alpha\nbeta\nuser line\n")).run("edit", { path: "e.txt", old_string: "beta", new_string: "gamma" });
    expect(out).toMatch(/^Error: e\.txt changed .*read it again/i);
    expect(await bytes("e.txt")).toBe("alpha\nbeta\nuser line\n");
  });

  it("does not recreate a file deleted while the prompt was open", async () => {
    await put("e.txt", "alpha\n");
    const gate: PermissionGate = {
      ...fakeGate(),
      async askEdit() {
        await fs.rm(path.join(root, "e.txt"));
        return { kind: "allow" };
      },
    };
    const out = await tools(gate).run("edit", { path: "e.txt", old_string: "alpha", new_string: "beta" });
    expect(out).toMatch(/^Error: e\.txt changed .*read it again/i);
    await expect(fs.stat(path.join(root, "e.txt"))).rejects.toThrow();
  });
});

describe("write", () => {
  it("write keeps BOM and CRLF of an existing file", async () => {
    await put("w.txt", Buffer.from("﻿old\r\nfile\r\n", "utf8"));
    const gate = fakeGate();
    const out = await tools(gate).run("write", { path: "w.txt", content: "new\ncontent\n" });
    expect(out).not.toMatch(/^Error/);
    const b = await fs.readFile(path.join(root, "w.txt"));
    expect([...b.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(b.subarray(3).toString("latin1")).toBe("new\r\ncontent\r\n");
    expect(gate.calls[0].kind).toBe("edit");
    expect(gate.calls[0].b).toContain("-old");
  });

  it("write new file uses LF", async () => {
    const gate = fakeGate();
    const out = await tools(gate).run("write", { path: "sub/dir/n.txt", content: "a\r\nb\r\n" });
    expect(out).not.toMatch(/^Error/);
    const b = await fs.readFile(path.join(root, "sub", "dir", "n.txt"));
    expect(b.toString("latin1")).toBe("a\nb\n");
    expect(gate.calls[0].b).toContain("a\nb\n");
  });

  it("denied write creates nothing", async () => {
    const out = await tools(fakeGate({ kind: "deny" })).run("write", { path: "n.txt", content: "x" });
    expect(out).toBe("The user declined this action.");
    await expect(fs.stat(path.join(root, "n.txt"))).rejects.toThrow();
  });

  it("does not overwrite a file changed while the prompt was open", async () => {
    await put("w.txt", "old\n");
    const out = await tools(changingGate("w.txt", "saved by the user\n")).run("write", { path: "w.txt", content: "new\n" });
    expect(out).toMatch(/^Error: w\.txt changed .*read it again/i);
    expect(await bytes("w.txt")).toBe("saved by the user\n");
  });

  it("does not overwrite a file created while the prompt was open", async () => {
    const out = await tools(changingGate("n.txt", "made by the user\n")).run("write", { path: "n.txt", content: "new\n" });
    expect(out).toMatch(/^Error: n\.txt changed .*read it again/i);
    expect(await bytes("n.txt")).toBe("made by the user\n");
  });
});

/** A gate that allows, but first changes `rel` on disk (the user saving it while the prompt is open). */
function changingGate(rel: string, text: string): PermissionGate {
  return {
    ...fakeGate(),
    async askEdit() {
      await fs.writeFile(path.join(root, rel), text);
      return { kind: "allow" };
    },
  };
}

describe("read", () => {
  it("read refuses binary", async () => {
    await put("x.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
    expect(await tools().run("read", { path: "x.bin" })).toBe("Error: binary file");
  });

  it("read refuses UTF-16", async () => {
    await put("u.txt", Buffer.from([0xff, 0xfe, 0x61, 0x00]));
    expect(await tools().run("read", { path: "u.txt" })).toBe("Error: unsupported encoding (UTF-16)");
  });

  it("read offset/limit and footer", async () => {
    await put("r.txt", "l1\r\nl2\nl3\r\nl4\nl5\n");
    expect(await tools().run("read", { path: "r.txt" })).toBe("1\tl1\n2\tl2\n3\tl3\n4\tl4\n5\tl5");
    expect(await tools().run("read", { path: "r.txt", offset: 2, limit: 2 })).toBe(
      "2\tl2\n3\tl3\n\n(showing lines 2–3 of 5)",
    );
    expect(await tools().run("read", { path: "r.txt", offset: 9 })).toMatch(/^Error: /);
  });

  it("cuts long lines and caps the output size", async () => {
    await put("long.txt", "x".repeat(2500) + "\nshort\n");
    const out = await tools().run("read", { path: "long.txt" });
    const first = out.split("\n")[0];
    expect(first.length).toBeLessThan(2100);
    expect(out).toContain("2\tshort");
    await put("big.txt", ("y".repeat(1000) + "\n").repeat(1000));
    const big = await tools().run("read", { path: "big.txt" });
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(256 * 1024 + 200);
    expect(big).toMatch(/\(showing lines 1–\d+ of 1000\)$/);
  });

  it("tool_output limits applied and clamped", async () => {
    expect(outputCaps(undefined)).toEqual({ maxLines: 2000, maxBytes: 256 * 1024, shellChars: 30_000 });
    expect(outputCaps({ max_lines: 50, max_bytes: 4096 })).toEqual({ maxLines: 50, maxBytes: 4096, shellChars: 4096 });
    expect(outputCaps({ max_lines: 999_999, max_bytes: 50_000_000 })).toEqual({ maxLines: 20_000, maxBytes: 1024 * 1024, shellChars: 1024 * 1024 });
    expect(outputCaps({ max_lines: 10 })).toEqual({ maxLines: 10, maxBytes: 256 * 1024, shellChars: 30_000 });

    await put("many.txt", Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const read = createFileTools({ root, host: { invoke: noHost }, permissions: fakeGate(), caps: outputCaps({ max_lines: 5, max_bytes: 4096 }) })[0];
    expect(read.definition.description).toContain("up to 5 lines");
    const out = await read.run({ path: "many.txt" }, {} as ToolContext);
    expect(out).toBe("1\tline 1\n2\tline 2\n3\tline 3\n4\tline 4\n5\tline 5\n\n(showing lines 1–5 of 30)");
    await put("wide.txt", ("z".repeat(500) + "\n").repeat(100));
    const small = createFileTools({ root, host: { invoke: noHost }, permissions: fakeGate(), caps: outputCaps({ max_bytes: 2000 }) })[0];
    const wide = await small.run({ path: "wide.txt" }, {} as ToolContext);
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(2000 + 100);
    expect(wide).toMatch(/\(showing lines 1–3 of 100\)$/);
  });

  it("asks before reading outside the folder, and returns the denial", async () => {
    await fs.writeFile(path.join(outside, "s.txt"), "secret\n");
    const gate = fakeGate({ kind: "deny" });
    expect(await tools(gate).run("read", { path: path.join(outside, "s.txt") })).toBe("The user declined this action.");
    expect(gate.calls).toEqual([{ kind: "outside", a: "read", b: path.join(outside, "s.txt") }]);
    expect(await tools(fakeGate()).run("read", { path: path.join(outside, "s.txt") })).toBe("1\tsecret");
  });

  it("does not ask inside the folder", async () => {
    await put("a.txt", "a");
    const gate = fakeGate({ kind: "deny" });
    expect(await tools(gate).run("read", { path: "a.txt" })).toBe("1\ta");
    expect(gate.calls).toEqual([]);
  });

  it("inside the folder the read-only tools check read rules (askRead); edit and write don't", async () => {
    const p = await put(".env", "KEY=1");
    const seen: Array<[string, string]> = [];
    const gate: PermissionGate = {
      ...fakeGate(),
      async askRead(tool, file) {
        seen.push([tool, file]);
        return { kind: "deny", text: "refused by rule" };
      },
    };
    expect(await tools(gate).run("read", { path: ".env" })).toBe("refused by rule");
    expect(await tools(gate).run("list", { path: "." })).toBe("refused by rule");
    expect(seen).toEqual([
      ["read", p],
      ["list", root],
    ]);
    await tools(gate).run("write", { path: "n.txt", content: "x" });
    expect(seen).toHaveLength(2);
  });
});

describe("write passes its tool name to askEdit", () => {
  it("so write rules (falling back to edit rules) apply", async () => {
    const tools3: string[] = [];
    const gate: PermissionGate = { ...fakeGate(), askEdit: async (_p, _d, tool) => (tools3.push(tool ?? "edit"), { kind: "allow" }) };
    await tools(gate).run("write", { path: "n.txt", content: "x" });
    await tools(gate).run("write", { path: "n.txt", content: "y" });
    await tools(gate).run("edit", { path: "n.txt", old_string: "y", new_string: "z" });
    expect(tools3).toEqual(["write", "write", "edit"]);
  });
});

describe("list", () => {
  it("lists folders first with a slash", async () => {
    await put("b.txt", "");
    await put("sub/x.txt", "");
    await put("a.txt", "");
    expect(await tools().run("list", {})).toBe("sub/\na.txt\nb.txt");
    expect(await tools().run("list", { path: "sub" })).toBe("x.txt");
  });

  it("asks for a folder outside", async () => {
    const gate = fakeGate({ kind: "deny" });
    expect(await tools(gate).run("list", { path: ".." })).toBe("The user declined this action.");
    expect(gate.calls[0]).toMatchObject({ kind: "outside", a: "list" });
  });
});

describe("glob and grep", () => {
  it("glob passes the resolved folder to fs_glob and reports results", async () => {
    await fs.mkdir(path.join(root, "src"));
    const calls: Array<[string, Record<string, unknown>]> = [];
    const invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
      calls.push([cmd, args]);
      return { files: ["a.ts", "b/c.ts"], truncated: true };
    }) as Invoke;
    const out = await tools(fakeGate(), invoke).run("glob", { pattern: "**/*.ts", path: "src" });
    expect(calls[0][0]).toBe("fs_glob");
    expect(String(calls[0][1].dir).toLowerCase()).toBe(path.join(root, "src").toLowerCase());
    expect(calls[0][1].pattern).toBe("**/*.ts");
    expect(out).toContain("src/a.ts");
    expect(out).toContain("src/b/c.ts");
    expect(out).toMatch(/truncated/i);
  });

  it("glob description tells the model to use **/ for recursion", () => {
    const g = tools().list.find((t) => t.definition.name === "glob")!;
    expect(g.definition.description).toContain("**/");
  });

  it("glob rejects a pattern that climbs out of the folder", async () => {
    expect(await tools().run("glob", { pattern: "../**/*" })).toMatch(/^Error: /);
  });

  it("glob asks for a folder outside", async () => {
    const gate = fakeGate({ kind: "deny" });
    expect(await tools(gate).run("glob", { pattern: "*", path: outside })).toBe("The user declined this action.");
    expect(gate.calls[0]).toMatchObject({ kind: "outside", a: "glob" });
  });

  it("grep formats matches and maps host errors to Error strings", async () => {
    let reply: unknown = { matches: [{ file: "a.ts", line: 3, text: "const x = 1;" }], truncated: false };
    const calls: Array<Record<string, unknown>> = [];
    const invoke = (async (_cmd: string, args: Record<string, unknown> = {}) => {
      calls.push(args);
      if (reply instanceof Error) throw { kind: "parse", message: "regex parse error" };
      return reply;
    }) as Invoke;
    const t = tools(fakeGate(), invoke);
    expect(await t.run("grep", { pattern: "const", include: "*.ts", case_insensitive: true })).toBe("a.ts:3: const x = 1;");
    expect(calls[0]).toMatchObject({ pattern: "const", include: "*.ts", caseInsensitive: true });
    reply = new Error();
    expect(await t.run("grep", { pattern: "(" })).toMatch(/^Error: .*regex/);
    reply = { matches: [], truncated: false };
    expect(await t.run("grep", { pattern: "zzz" })).toBe("No matches found.");
  });

  it("grep on a single file escapes glob characters in its name", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const invoke = (async (_cmd: string, args: Record<string, unknown> = {}) => {
      calls.push(args);
      return { matches: [], truncated: false };
    }) as Invoke;
    const names = ["[id].tsx", "[...slug].tsx", "{a,b}.ts", "!x.ts"];
    for (const name of names) await put(path.join("app", name), "t\n");
    const t = tools(fakeGate(), invoke);
    for (const name of names) await t.run("grep", { pattern: "t", path: `app/${name}` });
    expect(calls.map((c) => c.include)).toEqual(["[[]id[]].tsx", "[[]...slug[]].tsx", "[{]a,b[}].ts", "!x.ts"]);
    expect(globLiteral("a*b?.ts")).toBe("a[*]b[?].ts");
  });

  it("grep on a single file reports that file's matches", async () => {
    await put(path.join("app", "[id].tsx"), "t\n");
    const invoke = (async () => ({ matches: [{ file: "[id].tsx", line: 1, text: "t" }, { file: "sub/[id].tsx", line: 1, text: "t" }], truncated: false })) as Invoke;
    expect(await tools(fakeGate(), invoke).run("grep", { pattern: "t", path: "app/[id].tsx" })).toBe("app/[id].tsx:1: t");
  });

  it("grep asks for a folder outside", async () => {
    const gate = fakeGate({ kind: "deny" });
    expect(await tools(gate).run("grep", { pattern: "x", path: "..\\elsewhere" })).toBe("The user declined this action.");
    expect(gate.calls[0]).toMatchObject({ kind: "outside", a: "grep" });
  });
});

describe("searches respect read rules", () => {
  async function ruleGate(rules: Record<string, "allow" | "ask" | "deny">) {
    const store = new PermissionStore(path.join(tmp, "data", "permissions.json"));
    await store.load();
    return new Gate(root, store, async () => ({ option: "deny" }), { layers: [{ source: "s.json", trusted: true, rules: { read: rules } }] });
  }
  const SEARCHED = "(Files hidden by your settings are not searched.)";
  const LISTED = "(Files hidden by your settings are not listed.)";
  const grepWith = (matches: Array<{ file: string; line: number; text: string }>) => (async () => ({ matches, truncated: false })) as Invoke;

  it("grep over . leaves out files under a read deny or ask rule; the output is the same whether they matched or not", async () => {
    const gate = await ruleGate({ "secrets/**": "deny", "*.pem": "ask" });
    const visible = { file: "src/a.ts", line: 1, text: "key = 1" };
    const withHidden = await tools(gate, grepWith([visible, { file: "secrets/k.txt", line: 1, text: "key = hunter2" }, { file: "certs/server.pem", line: 2, text: "key" }])).run("grep", { pattern: "key" });
    const without = await tools(gate, grepWith([visible])).run("grep", { pattern: "key" });
    expect(withHidden).toBe(`src/a.ts:1: key = 1\n\n${SEARCHED}`);
    expect(without).toBe(withHidden);
    // Nothing visible: also the same either way.
    const onlyHidden = await tools(gate, grepWith([{ file: "secrets/k.txt", line: 1, text: "x" }])).run("grep", { pattern: "x" });
    const none = await tools(gate, grepWith([])).run("grep", { pattern: "x" });
    expect(onlyHidden).toBe(`No matches found.\n\n${SEARCHED}`);
    expect(none).toBe(onlyHidden);
  });

  it("no note without read deny/ask rules", async () => {
    const gate = await ruleGate({ "src/**": "allow" });
    expect(await tools(gate, grepWith([{ file: "a.ts", line: 1, text: "x" }])).run("grep", { pattern: "x" })).toBe("a.ts:1: x");
  });

  it("glob and list leave hidden entries out with a fixed note", async () => {
    const gate = await ruleGate({ secrets: "deny", ".env": "deny" });
    const globOut = (files: string[]) => tools(gate, (async () => ({ files, truncated: false })) as Invoke).run("glob", { pattern: "**/*" });
    expect(await globOut(["src/a.ts", "secrets/k.txt", "config/.env"])).toBe(`src/a.ts\n\n${LISTED}`);
    expect(await globOut(["src/a.ts"])).toBe(`src/a.ts\n\n${LISTED}`);
    await put("a.txt", "x");
    const before = await tools(gate).run("list", {});
    await put("secrets/k.txt", "x");
    await put(".env", "x");
    expect(await tools(gate).run("list", {})).toBe(before);
    expect(before).toBe(`a.txt\n\n${LISTED}`);
  });
});

describe("UNC and device paths are asked about before any file-system access", () => {
  const UNC = "\\\\zc-no-such-host.invalid\\share\\x.txt";
  const FS_CALLS = ["realpath", "lstat", "readlink", "stat", "readFile", "readdir", "open"] as const;

  /** Records every fs call (and the prompt) in order; calls on UNC paths fail fast (never reach a network). */
  function spyFs(events: string[]) {
    const spies = FS_CALLS.map((name) => {
      const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[name].bind(fs);
      return vi.spyOn(fs as unknown as Record<string, (...a: unknown[]) => unknown>, name).mockImplementation((...a: unknown[]) => {
        const p = String(a[0]);
        events.push(`fs:${name}:${p}`);
        if (/^[\\/]{2}/.test(p)) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        return real(...a);
      });
    });
    return () => spies.forEach((s) => s.mockRestore());
  }

  function orderedGate(events: string[], answer: Decision): PermissionGate {
    return {
      ...fakeGate(answer),
      async askOutside(tool, p) {
        events.push(`ask:${tool}:${p}`);
        return answer;
      },
    };
  }

  for (const p of [UNC, "//zc-no-such-host.invalid/share/x.txt", "\\\\?\\UNC\\zc-no-such-host.invalid\\share\\x.txt", "\\\\.\\pipe\\x"]) {
    it(`read ${p}: denied, no fs call at all`, async () => {
      const events: string[] = [];
      const restore = spyFs(events);
      try {
        expect(await tools(orderedGate(events, { kind: "deny" })).run("read", { path: p })).toBe("The user declined this action.");
      } finally {
        restore();
      }
      expect(events).toHaveLength(1);
      expect(events[0]).toMatch(/^ask:read:/);
    });
  }

  it("read of a UNC path: the prompt comes before any fs call on it", async () => {
    const events: string[] = [];
    const restore = spyFs(events);
    try {
      await tools(orderedGate(events, { kind: "allow" })).run("read", { path: UNC });
    } finally {
      restore();
    }
    expect(events[0]).toBe(`ask:read:${UNC}`);
    expect(events.filter((e) => e.startsWith("ask:"))).toHaveLength(1);
  });

  it("..\..\ out of the folder is asked about before its real path is looked up", async () => {
    const events: string[] = [];
    const restore = spyFs(events);
    try {
      await tools(orderedGate(events, { kind: "deny" })).run("read", { path: "..\\..\\x.txt" });
    } finally {
      restore();
    }
    const ask = events.findIndex((e) => e.startsWith("ask:"));
    expect(ask).toBeGreaterThanOrEqual(0);
    // Only the project folder itself may be looked up before the prompt.
    expect(events.slice(0, ask)).toEqual([`fs:realpath:${root}`]);
    expect(events.slice(ask + 1)).toEqual([]);
  });
});

describe("an outside path through a link is re-checked by its real target", () => {
  const slash = (p: string) => p.split(path.sep).join("/");
  let tools2: string;
  let secret: string;
  let link: string;

  beforeEach(async () => {
    tools2 = path.join(tmp, "tools");
    secret = path.join(tmp, "ssh");
    await fs.mkdir(tools2);
    await fs.mkdir(secret);
    await fs.writeFile(path.join(secret, "id_rsa"), "PRIVATE KEY\n");
    link = path.join(tools2, "x");
    await fs.symlink(secret, link, "junction");
  });

  async function ruleGate(rules: Record<string, "allow" | "ask" | "deny">, answer: "once" | "deny" = "deny") {
    const store = new PermissionStore(path.join(tmp, "data", "permissions.json"));
    await store.load();
    const asked: string[] = [];
    const gate = new Gate(root, store, async (req) => (asked.push(req.detail), { option: answer }), {
      layers: [{ source: "s.json", trusted: true, rules: { read: rules } }],
    });
    return { gate, asked };
  }

  it("an allow rule on the link's folder doesn't beat a deny rule on the target", async () => {
    const { gate, asked } = await ruleGate({ [`${slash(tools2)}/**`]: "allow", [`${slash(secret)}/**`]: "deny" });
    const out = await tools(gate).run("read", { path: path.join(link, "id_rsa") });
    expect(out).toContain("not allowed by the user's settings");
    expect(out).not.toContain("PRIVATE KEY");
    expect(asked).toEqual([]);
  });

  it("allowing the link asks again, naming link → target", async () => {
    const { gate, asked } = await ruleGate({}, "once");
    const given = path.join(link, "id_rsa");
    const target = path.join(secret, "id_rsa");
    expect(await tools(gate).run("read", { path: given })).toBe("1\tPRIVATE KEY");
    expect(asked).toEqual([given, `${given} → ${target}`]);
  });

  it("a plain outside file (no link) asks only once", async () => {
    const { gate, asked } = await ruleGate({}, "once");
    const plain = path.join(secret, "id_rsa");
    expect(await tools(gate).run("read", { path: plain })).toBe("1\tPRIVATE KEY");
    expect(asked).toEqual([plain]);
  });
});
