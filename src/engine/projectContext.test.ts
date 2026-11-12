import { beforeEach, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { estimateTokens } from "./context";
import { buildProjectBlock, combineRetrievers, projectRetriever } from "./projectContext";
import { buildSystemPrompt } from "./prompt";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import { enabledTools } from "./tools/registry";
import type { Retrieval } from "./rag";
import type { WsFile } from "./types";

const f = (name: string, size: number, extra: Partial<WsFile> = {}): WsFile => ({
  id: name, projectId: "p1", relPath: `Acme/${name}`, name, format: name.split(".").pop()!, size, mtime: new Date(2026, 10, 13, 0, 30).getTime(), // local: just after midnight
  extModified: false, hasSource: false, origin: "agent", createdAt: 1, updatedAt: 1, ...extra,
});
beforeEach(() => vi.mocked(invoke).mockClear());
const read = async (x: WsFile) => `content of ${x.name}`;

describe("buildProjectBlock", () => {
  it("lists every file and includes small text files in full", async () => {
    const files = [f("notes.md", 10), f("report.pdf", 5000), f("data.csv", 20)];
    const b = await buildProjectBlock({ name: "Acme" }, files, read, 10_000);
    expect(b.startsWith('<project name="Acme">')).toBe(true);
    expect(b).toContain("notes.md · md · 10 bytes · modified 2026-11-13");
    expect(b).toContain("report.pdf · pdf");
    expect(b).toContain('<file name="notes.md">\ncontent of notes.md\n</file>');
    expect(b).toContain('<file name="data.csv">');
    expect(b).not.toContain('<file name="report.pdf">');
    expect(b).toContain("Other files are listed only; use read_file to read them.");
    expect(b.endsWith("</project>")).toBe(true);
  });

  it("lists a file that would exceed the budget without its contents", async () => {
    const big = async (x: WsFile) => (x.name === "big.md" ? "x".repeat(400) : "ok");
    const b = await buildProjectBlock({ name: "Acme" }, [f("big.md", 400), f("small.md", 2)], big, 330);
    expect(b).toContain('<file name="small.md">');
    expect(b).not.toContain('<file name="big.md">');
    expect(b).toContain("big.md · md");
  });

  it("never reads an externally modified docx from its stale source", async () => {
    const reader = vi.fn(read);
    const b = await buildProjectBlock({ name: "A" }, [f("a.docx", 9, { hasSource: true, extModified: true })], reader, 1000);
    expect(b).toContain("a.docx · docx");
    expect(b).not.toContain("<file ");
    expect(reader).not.toHaveBeenCalled();
  });

  it("includes a current generated docx via its source, and lists a pdf only", async () => {
    const b = await buildProjectBlock({ name: "A" }, [f("a.docx", 9, { hasSource: true }), f("b.pdf", 9)], read, 1000);
    expect(b).toContain('<file name="a.docx">');
    expect(b).not.toContain('<file name="b.pdf">');
  });
});

describe("retrievers", () => {
  const r = (block: string, extra: Partial<Retrieval> = {}): Retrieval => ({ block, sources: [], tokens: block.length, notices: [], ...extra });

  it("combineRetrievers puts the project block first and merges sources and notices", async () => {
    const src = (n: number) => ({ n }) as unknown as Retrieval["sources"][number];
    const a = async () => r("PROJECT", { sources: [src(1)], notices: ["a"] });
    const b = async () => r("KB", { sources: [src(2)], notices: ["b"] });
    const out = await combineRetrievers(a, b)!("q", 1000, new AbortController().signal);
    expect(out!.block).toBe("PROJECT\n\nKB");
    expect(out!.sources).toHaveLength(2);
    expect(out!.notices).toEqual(["a", "b"]);
    expect(combineRetrievers(undefined, b)).toBe(b);
    expect(combineRetrievers(a, undefined)).toBe(a);
    expect(combineRetrievers()).toBeUndefined();
  });

  it("projectRetriever returns a block with tokens, and a missing-folder block on failure", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "project_list") return [{ id: "p1", name: "Acme" }];
      if (cmd === "workspace_rescan") return [f("n.md", 3)];
      if (cmd === "workspace_read") return { file: f("n.md", 3), text: "hello" };
      return undefined;
    });
    const ok = await projectRetriever("p1")!("q", 1000, new AbortController().signal);
    expect(ok!.block).toContain('<file name="n.md">\nhello\n</file>');
    expect(ok!.tokens).toBe(estimateTokens(ok!.block));

    vi.mocked(invoke).mockImplementation(async (cmd: string) => { if (cmd === "project_list" || cmd === "workspace_rescan") throw new Error("gone"); });
    const bad = await projectRetriever("p1")!("q", 1000, new AbortController().signal);
    expect(bad!.block).toContain("project folder is missing");
  });
});

describe("project chats", () => {
  it("enabledTools turns the workspace tools on in a project even when globally off", () => {
    const s = { ...DEFAULT_SETTINGS, tools: { ...DEFAULT_SETTINGS.tools, workspace: { ...DEFAULT_SETTINGS.tools.workspace, enabled: false } } };
    const names = (inProject: boolean) => enabledTools(s, undefined, { inProject }).map((t) => t.definition.name);
    expect(names(false)).not.toContain("create_file");
    expect(names(true)).toContain("create_file");
  });

  it("buildSystemPrompt does not depend on the project (byte-stable)", () => {
    const conv = { systemPrompt: "be brief" };
    expect(buildSystemPrompt(DEFAULT_SETTINGS, conv, true)).toBe(buildSystemPrompt(DEFAULT_SETTINGS, { ...conv, projectId: "p1" } as typeof conv, true));
  });
});

describe("budget", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => f(`f${i}.pdf`, 9));

  it("counts the list and wrappers against the whole block", async () => {
    const files = [f("a.md", 100), f("b.md", 100), f("c.md", 100)];
    const big = async () => "y".repeat(100);
    for (const budget of [200, 330, 500, 900]) {
      const b = await buildProjectBlock({ name: "Acme" }, files, big, budget);
      expect(b.length).toBeLessThanOrEqual(budget);
    }
  });

  it("caps the list at 200 entries and says how many more", async () => {
    const b = await buildProjectBlock({ name: "A" }, many(250), read, 30_000);
    expect(b).toContain("f199.pdf");
    expect(b).not.toContain("f200.pdf");
    expect(b).toContain("…and 50 more files; use list_files to see all");
  });

  it("lists a docx whose source is missing without an empty file entry", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "project_list") return [{ id: "p1", name: "Acme" }];
      if (cmd === "workspace_rescan") return [f("a.docx", 9, { hasSource: true })];
      if (cmd === "workspace_read") return { file: f("a.docx", 9), text: "rendered", source: null };
      return undefined;
    });
    const out = await projectRetriever("p1")!("q", 1000, new AbortController().signal);
    expect(out!.block).toContain("a.docx · docx");
    expect(out!.block).not.toContain("<file ");
  });

  it("project block plus KB never exceeds maxTokens, and KB is skipped when little remains", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "project_list") return [{ id: "p1", name: "Acme" }];
      if (cmd === "workspace_rescan") return [...many(300), f("n.md", 3000)];
      if (cmd === "workspace_read") return { file: f("n.md", 3000), text: "z".repeat(3000) };
      return undefined;
    });
    const sig = new AbortController().signal;
    const kb = vi.fn(async (_q: string, max: number): Promise<Retrieval> => ({ block: "k".repeat(Math.floor(max * 3.5)), sources: [], tokens: max, notices: [] }));
    for (const max of [400, 1000, 4000, 20_000]) {
      const out = await combineRetrievers(projectRetriever("p1", { withKb: true }), kb)!("q", max, sig);
      expect(out!.tokens).toBeLessThanOrEqual(max);
    }
    const alone = await projectRetriever("p1")!("q", 1000, sig);
    expect(alone!.tokens).toBeLessThanOrEqual(1000);
    kb.mockClear();
    const hog = async (): Promise<Retrieval> => ({ block: "p", sources: [], tokens: 900, notices: [] });
    await combineRetrievers(hog, kb)!("q", 1000, sig);
    expect(kb).not.toHaveBeenCalled();
  });

  it("one retriever failing keeps the other's block", async () => {
    const ok = async (): Promise<Retrieval> => ({ block: "P", sources: [], tokens: 1, notices: [] });
    const bad = async (): Promise<Retrieval> => { throw new Error("kb down"); };
    const sig = new AbortController().signal;
    expect((await combineRetrievers(ok, bad)!("q", 1000, sig))!.block).toBe("P");
    expect((await combineRetrievers(bad, ok)!("q", 1000, sig))!.block).toBe("P");
  });
});
