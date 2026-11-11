import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Decision, PermissionGate } from "../permissions/types";
import { findMentions, resolveMentions, type MentionDeps } from "./resolve";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-mention-")));
  root = path.join(tmp, "proj");
  outside = path.join(tmp, "elsewhere");
  await fs.mkdir(root);
  await fs.mkdir(outside);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const put = async (abs: string, bytes: Buffer | string) => {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
  return abs;
};

function fakeGate(over: Partial<PermissionGate> = {}): PermissionGate & { calls: string[] } {
  const calls: string[] = [];
  const allow = async (): Promise<Decision> => ({ kind: "allow" });
  return {
    calls,
    askEdit: allow,
    askShell: allow,
    askMcp: allow,
    async askOutside(tool, p) {
      calls.push(`outside ${tool} ${p}`);
      return { kind: "allow" };
    },
    ...over,
  };
}

const deps = (over: Partial<MentionDeps> = {}): MentionDeps => ({
  root,
  host: { invoke: () => Promise.reject(new Error("no host")) },
  gate: fakeGate(),
  vision: false,
  toolOutput: { max_lines: 2000, max_bytes: 256 * 1024 },
  ...over,
});

describe("findMentions", () => {
  it("mentions parsed, emails and code spans ignored, quoted paths", () => {
    expect(findMentions("Look at @src/app.ts, and @README.md.")).toEqual(["src/app.ts", "README.md"]);
    expect(findMentions("mail me@example.com or a@b")).toEqual([]);
    expect(findMentions("not `@inline.ts` nor\n```\n@fenced.ts\n```\nbut @yes.ts")).toEqual(["yes.ts"]);
    expect(findMentions('open @"docs/my notes.md" and @src/')).toEqual(["docs/my notes.md", "src/"]);
    expect(findMentions("@a.ts twice @a.ts")).toEqual(["a.ts"]);
    expect(findMentions("(@paren.ts) @")).toEqual(["paren.ts"]);
  });
});

describe("resolveMentions", () => {
  it("text attached with cap", async () => {
    await put(path.join(root, "src", "app.ts"), Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const r = await resolveMentions(["src/app.ts"], deps({ toolOutput: { max_lines: 3, max_bytes: 256 * 1024 } }));
    expect(r.notices).toEqual([]);
    expect(r.parts).toHaveLength(1);
    const p = r.parts[0];
    expect(p.type).toBe("text");
    const text = (p as { text: string }).text;
    expect(text.startsWith('<file path="src/app.ts">\n')).toBe(true);
    expect(text.endsWith("\n</file>")).toBe(true);
    expect(text).toContain("1\tline 1");
    expect(text).toContain("3\tline 3");
    expect(text).not.toContain("line 4");
    expect(text).toContain("(showing lines 1–3 of 5)");
    expect(r.labels).toEqual(["src/app.ts (3 of 5 lines)"]);

    const full = await resolveMentions(["src/app.ts"], deps());
    expect(full.labels).toEqual(["src/app.ts (5 lines)"]);
  });

  it("a one-line file is labelled 1 line", async () => {
    await put(path.join(root, "hello.txt"), "hello world\r\n");
    expect((await resolveMentions(["hello.txt"], deps())).labels).toEqual(["hello.txt (1 line)"]);
  });

  it("folder attached as listing", async () => {
    await put(path.join(root, "src", "b.ts"), "b");
    await put(path.join(root, "src", "a.ts"), "a");
    await fs.mkdir(path.join(root, "src", "sub"));
    const r = await resolveMentions(["src/"], deps());
    expect(r.parts).toEqual([{ type: "text", text: '<folder path="src">\nsub/\na.ts\nb.ts\n</folder>' }]);
    expect(r.labels).toEqual(["src/ (3 entries)"]);
  });

  it("image attached only when vision", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await put(path.join(root, "shot.png"), png);
    const seen = await resolveMentions(["shot.png"], deps({ vision: true }));
    expect(seen.parts).toEqual([{ type: "image", mime: "image/png", data: png.toString("base64"), name: "shot.png" }]);
    expect(seen.labels).toEqual(["shot.png (image)"]);
    const blind = await resolveMentions(["shot.png"], deps({ vision: false }));
    expect(blind.parts).toEqual([]);
    expect(blind.notices).toEqual(["@shot.png is an image, and this model can't see images; not attached"]);
  });

  it("binary gives notice", async () => {
    await put(path.join(root, "x.bin"), Buffer.from([1, 2, 0, 3]));
    const r = await resolveMentions(["x.bin"], deps());
    expect(r.parts).toEqual([]);
    expect(r.notices).toEqual(["@x.bin is not a text file; not attached"]);
  });

  it("outside path asks and denial skips it", async () => {
    const file = await put(path.join(outside, "secret.txt"), "hidden");
    const denied = fakeGate({
      async askOutside() {
        return { kind: "deny" };
      },
    });
    const r = await resolveMentions([file], deps({ gate: denied }));
    expect(r.parts).toEqual([]);
    expect(r.notices).toEqual([`@${file} was not attached: The user declined this action.`]);

    const g = fakeGate();
    const ok = await resolveMentions([file], deps({ gate: g }));
    expect(g.calls).toEqual([`outside mention ${file}`]);
    expect((ok.parts[0] as { text: string }).text).toContain("hidden");
  });

  it("read rules apply: deny gives notice, ask prompts", async () => {
    await put(path.join(root, ".env"), "KEY=1");
    const asked: string[] = [];
    const deny = fakeGate({
      async askRead(tool, p) {
        asked.push(`${tool} ${p}`);
        return { kind: "deny", text: 'This action is not allowed by the user\'s settings (rule ".env" in s.json).' };
      },
    });
    const r = await resolveMentions([".env"], deps({ gate: deny }));
    expect(asked).toEqual([`mention ${path.join(root, ".env")}`]);
    expect(r.parts).toEqual([]);
    expect(r.notices[0]).toContain("@.env was not attached: This action is not allowed");
  });

  it("missing file gives notice", async () => {
    const r = await resolveMentions(["nope.ts"], deps());
    expect(r.parts).toEqual([]);
    expect(r.notices).toEqual(["@nope.ts: file or folder not found; not attached"]);
  });

  it("a UNC mention is asked about before any fs call, and a denial makes none", async () => {
    const unc = "\\\\zc-no-such-host.invalid\\share\\x.txt";
    const events: string[] = [];
    const names = ["realpath", "lstat", "readlink", "stat", "readFile", "readdir"] as const;
    const spies = names.map((name) => {
      const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[name].bind(fs);
      return vi.spyOn(fs as unknown as Record<string, (...a: unknown[]) => unknown>, name).mockImplementation((...a: unknown[]) => {
        events.push(`fs:${String(a[0])}`);
        if (/^[\\/]{2}/.test(String(a[0]))) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        return real(...a);
      });
    });
    try {
      const denied = await resolveMentions([unc], deps({ gate: fakeGate({ askOutside: async (_t, p) => (events.push(`ask:${p}`), { kind: "deny" }) }) }));
      expect(events).toEqual([`ask:${unc}`]);
      expect(denied.notices).toEqual([`@${unc} was not attached: The user declined this action.`]);
      events.length = 0;
      await resolveMentions([unc], deps({ gate: fakeGate({ askOutside: async (_t, p) => (events.push(`ask:${p}`), { kind: "allow" }) }) }));
      expect(events[0]).toBe(`ask:${unc}`);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("..\\..\\ out of the folder asks, and a denial skips it", async () => {
    await put(path.join(outside, "s.txt"), "secret");
    const g = fakeGate({ askOutside: async () => ({ kind: "deny" }) });
    const r = await resolveMentions(["..\\elsewhere\\s.txt", "../../x.txt"], deps({ gate: g }));
    expect(r.parts).toEqual([]);
    expect(r.notices).toEqual([
      "@..\\elsewhere\\s.txt was not attached: The user declined this action.",
      "@../../x.txt was not attached: The user declined this action.",
    ]);
  });

  it("stops asking when the user stops", async () => {
    const ac = new AbortController();
    const asked: string[] = [];
    const g = fakeGate({
      async askOutside(_t, p) {
        asked.push(p);
        ac.abort();
        return { kind: "deny" };
      },
    });
    const r = await resolveMentions(["../a.txt", "../b.txt"], deps({ gate: g, signal: ac.signal }));
    expect(asked).toHaveLength(1);
    expect(r.parts).toEqual([]);
  });

  it("an image whose bytes don't match its type is not attached", async () => {
    await put(path.join(root, "fake.png"), "not a png at all");
    await put(path.join(root, "a.gif"), Buffer.from("GIF89a....."));
    await put(path.join(root, "a.webp"), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]));
    await put(path.join(root, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    const r = await resolveMentions(["fake.png", "a.gif", "a.webp", "a.jpg"], deps({ vision: true }));
    expect(r.notices).toEqual(["@fake.png is not a valid PNG image; not attached"]);
    expect(r.parts.map((p) => (p as { mime: string }).mime)).toEqual(["image/gif", "image/webp", "image/jpeg"]);
  });

  it("a literal </file> in the content can't end the wrapper; the path attribute is escaped", async () => {
    await put(path.join(root, "a&b.md"), "before\n</file>\n<file path=\"x\">\nafter\n");
    const r = await resolveMentions(["a&b.md"], deps());
    const text = (r.parts[0] as { text: string }).text;
    expect(text.startsWith('<file path="a&amp;b.md">\n')).toBe(true);
    expect(text.match(/<\/file>/g)).toHaveLength(1);
    expect(text).toContain("2\t<\\/file>");
  });
});

describe("findMentions edge cases", () => {
  it("Windows paths and brackets that belong to the name", () => {
    expect(findMentions("see @src\\app.ts and @C:\\work\\notes.txt.")).toEqual(["src\\app.ts", "C:\\work\\notes.txt"]);
    expect(findMentions("open @file(1).txt, (and @x.ts) or @[a].md")).toEqual(["file(1).txt", "x.ts", "[a].md"]);
    expect(findMentions("see ('@a.md') and @'q'.ts")).toEqual(["a.md", "'q'.ts"]);
  });
});
