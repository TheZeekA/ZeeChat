import { vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../docs", async (orig) => ({
  ...(await orig<typeof import("../docs")>()),
  render: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), source: "SRC" })),
}));

import { invoke } from "@tauri-apps/api/core";
import { render } from "../docs";
import { DEFAULT_SETTINGS } from "../settingsDefaults";
import type { WsFile } from "../types";
import { enabledTools } from "./registry";
import type { ToolContext } from "./types";
import {
  createFileTool,
  editFileTool,
  listFilesTool,
  parseFileToolResult,
  readFileTool,
  scopeFor,
} from "./workspaceFiles";

const general: ToolContext = { settings: DEFAULT_SETTINGS, conversation: { id: "c1" } };
const inProject: ToolContext = { settings: DEFAULT_SETTINGS, conversation: { id: "c2", projectId: "p1" } };

function wsFile(over: Partial<WsFile> = {}): WsFile {
  return {
    id: "f1",
    projectId: null,
    relPath: "report.pdf",
    name: "report.pdf",
    format: "pdf",
    size: 2048,
    mtime: new Date(2026, 10, 13, 14, 5).getTime(),
    extModified: false,
    hasSource: true,
    conversationId: "c1",
    origin: "agent",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

type Handler = (args: Record<string, unknown>) => unknown;
/** Routes invoke() by command name; unrouted commands reject. */
function route(handlers: Record<string, Handler>) {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const h = handlers[cmd];
    if (!h) throw { kind: "io", message: `unexpected command ${cmd}` };
    return h((args ?? {}) as Record<string, unknown>);
  });
}
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, unknown>);

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(render).mockClear();
});

test("scopeFor: project chats get their project, other chats the general scope", () => {
  expect(scopeFor(general)).toEqual({ kind: "general" });
  expect(scopeFor({ settings: DEFAULT_SETTINGS })).toEqual({ kind: "general" });
  expect(scopeFor(inProject)).toEqual({ kind: "project", id: "p1" });
});

describe("create_file", () => {
  test("format wins over the extension: report.docx + pdf writes report.pdf in the general scope", async () => {
    route({ workspace_write: (a) => wsFile({ relPath: a.path as string, name: a.path as string }) });
    const out = await createFileTool.run({ name: "report.docx", format: "pdf", content: "# Hi" }, general);
    expect(render).toHaveBeenCalledWith("pdf", expect.objectContaining({ title: "report", content: "# Hi" }));
    const [w] = calls("workspace_write");
    expect(w).toMatchObject({ scope: { kind: "general" }, path: "report.pdf", mode: "create", source: "SRC", conversationId: "c1" });
    expect(w.dataB64).toBe("AQID");
    const parsed = parseFileToolResult(out);
    expect(parsed).toEqual({ ok: true, action: "created", fileId: "f1", name: "report.pdf", relPath: "report.pdf", project: null });
    expect(out.split("\n")[1]).toMatch(/report\.pdf/);
  });

  test("a project chat writes into its project", async () => {
    route({ workspace_write: () => wsFile({ projectId: "p1", relPath: "The Report/notes.md", name: "notes.md", format: "md" }) });
    const out = await createFileTool.run({ name: "notes.md", content: "hello" }, inProject);
    expect(calls("workspace_write")[0]).toMatchObject({ scope: { kind: "project", id: "p1" }, path: "notes.md", conversationId: "c2" });
    expect(parseFileToolResult(out)).toMatchObject({ action: "created", project: "The Report", relPath: "The Report/notes.md" });
  });

  test("a name without an extension gets the format's; an unknown extension is kept and the format's added", async () => {
    route({ workspace_write: (a) => wsFile({ name: a.path as string, relPath: a.path as string }) });
    await createFileTool.run({ name: "budget", format: "xlsx", sheets: [{ name: "A", rows: [["x", 1]] }] }, general);
    await createFileTool.run({ name: "plan.v2", format: "md", content: "x" }, general);
    expect(calls("workspace_write").map((c) => c.path)).toEqual(["budget.xlsx", "plan.v2.md"]);
  });

  test("invalid arguments give clear errors and write nothing", async () => {
    route({});
    const run = (args: Record<string, unknown>) => createFileTool.run(args, general);
    expect(await run({})).toMatch(/^Error: .*name/);
    expect(await run({ name: "x", format: "exe" })).toMatch(/^Error: unsupported file type/);
    expect(await run({ name: "a.pdf" })).toMatch(/^Error: .*content.*Markdown/);
    expect(await run({ name: "a.xlsx", content: "a,b" })).toMatch(/^Error: .*sheets/);
    expect(await run({ name: "a.xlsx", sheets: [{ name: "S", rows: ["a", "b"] }] })).toMatch(/^Error: sheet 1 \("S"\): row 1 must be an array/);
    expect(await run({ name: "a.xlsx", sheets: [{ rows: [] }] })).toMatch(/^Error: sheet 1 needs a name/);
    expect(await run({ name: "a.xlsx", sheets: [{ name: "S", rows: [[{ v: 1 }]] }] })).toMatch(/^Error: sheet 1 \("S"\): row 1, cell 1/);
    expect(await run({ name: "a.pptx", deck: { slides: [] } })).toMatch(/^Error: deck needs a title/);
    expect(await run({ name: "a.pptx", deck: { title: "T", slides: [] } })).toMatch(/^Error: deck needs at least one slide/);
    expect(
      await run({ name: "a.pptx", deck: { title: "T", slides: [{ layout: "title", title: "T" }, { layout: "bullets", title: "B" }] } }),
    ).toBe("Error: slide 2 (bullets) needs bullets");
    expect(await run({ name: "a.pptx", deck: { title: "T", slides: [{ layout: "chart", title: "C" }] } })).toMatch(
      /^Error: slide 1 has an unknown layout "chart"/,
    );
    expect(await run({ name: "a.pptx", deck: { title: "T", slides: [{ layout: "image", title: "I" }] } })).toBe(
      "Error: slide 1 (image) needs image",
    );
    expect(await run({ name: "a.pptx", deck: { title: "T", slides: [{ layout: "table", title: "Q", table: [] }] } })).toBe(
      "Error: slide 1 (table) needs table",
    );
    expect(await run({ name: "a.pptx", deck: { title: "T", slides: [{ layout: "table", title: "Q", table: [["a"], []] }] } })).toBe(
      "Error: slide 1 (table): table row 2 is empty; give every row at least one cell",
    );
    expect(render).not.toHaveBeenCalled();
    expect(calls("workspace_write")).toEqual([]);
  });

  test("sheets and deck sent as JSON strings are accepted", async () => {
    route({ workspace_write: (a) => wsFile({ name: a.path as string, relPath: a.path as string }) });
    const deck = { title: "T", slides: [{ layout: "table", title: "Q", table: [["a", 1]] }] };
    const out = await createFileTool.run({ name: "d.pptx", deck: JSON.stringify(deck) }, general);
    expect(parseFileToolResult(out)?.action).toBe("created");
    expect(render).toHaveBeenCalledWith("pptx", expect.objectContaining({ deck: { title: "T", slides: [{ layout: "table", title: "Q", table: [["a", "1"]] }] } }));
  });

  test("pptx image slides load images from the chat's own scope as data URLs", async () => {
    route({ workspace_write: () => wsFile(), workspace_read_bytes: () => "PHN2Zz4=" });
    await createFileTool.run({ name: "d.pptx", deck: { title: "T", slides: [{ layout: "image", title: "I", image: "chart.svg" }] } }, inProject);
    const loadImage = vi.mocked(render).mock.calls[0][1].loadImage!;
    expect(await loadImage("chart.svg")).toEqual({ data: "data:image/svg+xml;base64,PHN2Zz4=" });
    expect(calls("workspace_read_bytes")[0]).toEqual({ scope: { kind: "project", id: "p1" }, path: "chart.svg" });
  });

  test("Rust errors come back as Error: text", async () => {
    route({ workspace_write: () => { throw { kind: "io", message: "project folder is missing" }; } });
    expect(await createFileTool.run({ name: "a.md", content: "x" }, inProject)).toBe("Error: project folder is missing");
  });
});

describe("edit_file", () => {
  test("a generated file is overwritten in place", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "X.docx", relPath: "X.docx", format: "docx" }), text: "old", source: "# Old" }),
      workspace_write: (a) => wsFile({ name: "X.docx", relPath: a.path as string }),
    });
    const out = await editFileTool.run({ path: "X.docx", content: "# New" }, general);
    expect(calls("workspace_write")[0]).toMatchObject({ path: "X.docx", mode: "overwrite" });
    expect(render).toHaveBeenCalledWith("docx", expect.objectContaining({ title: "X", content: "# New" }));
    expect(parseFileToolResult(out)?.action).toBe("updated");
  });

  test("an ext_modified docx is saved as 'X (edited).docx', never overwritten", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "X.docx", relPath: "X.docx", format: "docx", extModified: true }), text: "t", source: "# Old" }),
      workspace_write: (a) => wsFile({ id: "f2", name: a.path as string, relPath: a.path as string }),
    });
    const out = await editFileTool.run({ path: "X.docx", content: "# New" }, general);
    expect(calls("workspace_write")).toHaveLength(1);
    expect(calls("workspace_write")[0]).toMatchObject({ path: "X (edited).docx", mode: "create" });
    expect(parseFileToolResult(out)).toMatchObject({ action: "saved_copy", fileId: "f2", name: "X (edited).docx" });
  });

  test("when Rust refuses the overwrite (edited by hand since the read), the edit is saved as a copy", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "X.docx", relPath: "X.docx", format: "docx" }), text: "t", source: "# Old" }),
      workspace_write: (a) => {
        if (a.mode === "overwrite") throw { kind: "io", message: "X.docx was changed outside ZeeChat" };
        return wsFile({ id: "f3", name: a.path as string, relPath: a.path as string });
      },
    });
    const out = await editFileTool.run({ path: "X.docx", content: "# New" }, general);
    expect(calls("workspace_write").map((c) => [c.path, c.mode])).toEqual([
      ["X.docx", "overwrite"],
      ["X (edited).docx", "create"],
    ]);
    expect(parseFileToolResult(out)).toMatchObject({ action: "saved_copy", fileId: "f3", name: "X (edited).docx" });
  });

  test("other overwrite failures are reported, not turned into copies", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "X.docx", relPath: "X.docx", format: "docx" }), text: "t", source: "# Old" }),
      workspace_write: () => {
        throw { kind: "io", message: "X.docx is open in another app; close it and try again" };
      },
    });
    expect(await editFileTool.run({ path: "X.docx", content: "# New" }, general)).toBe("Error: X.docx is open in another app; close it and try again");
    expect(calls("workspace_write")).toHaveLength(1);
  });

  test("a user's own text file is edited in place", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "a.md", relPath: "P/notes/a.md", origin: "user", hasSource: false }), text: "hello", source: null }),
      workspace_write: (a) => wsFile({ name: "a.md", relPath: `P/${a.path as string}` }),
    });
    const out = await editFileTool.run({ path: "notes/a.md", find: "hello", replace: "bye" }, inProject);
    expect(calls("workspace_write")[0]).toMatchObject({ path: "notes/a.md", mode: "overwrite" });
    expect(render).toHaveBeenCalledWith("text", expect.objectContaining({ content: "bye" }));
    expect(parseFileToolResult(out)?.action).toBe("updated");
  });

  test("a user's own document with no source is saved as a copy, in the same folder", async () => {
    route({
      workspace_read: () => ({ file: wsFile({ name: "a.docx", format: "docx", relPath: "P/notes/a.docx", origin: "user", hasSource: false }), text: "hello", source: null }),
      workspace_write: (a) => wsFile({ name: "a (edited).docx", relPath: `P/${a.path as string}` }),
    });
    const out = await editFileTool.run({ path: "notes/a.docx", content: "# New" }, inProject);
    expect(calls("workspace_write")[0]).toMatchObject({ path: "notes/a (edited).docx", mode: "create" });
    expect(parseFileToolResult(out)?.action).toBe("saved_copy");
  });

  test("find/replace edits the stored source, and reports missing text", async () => {
    route({
      workspace_read: () => ({ file: wsFile(), text: "Hi there", source: "# Hi\n\nthere" }),
      workspace_write: () => wsFile(),
    });
    expect(await editFileTool.run({ path: "report.pdf", find: "nope", replace: "x" }, general)).toBe("Error: text not found");
    expect(calls("workspace_write")).toEqual([]);
    await editFileTool.run({ path: "report.pdf", find: "there", replace: "everyone" }, general);
    expect(render).toHaveBeenCalledWith("pdf", expect.objectContaining({ content: "# Hi\n\neveryone" }));
  });

  test("find/replace needs a text format or a stored source", async () => {
    route({ workspace_read: () => ({ file: wsFile({ name: "u.pdf", origin: "user", hasSource: false }), text: "Hi", source: null }) });
    expect(await editFileTool.run({ path: "u.pdf", find: "Hi", replace: "Yo" }, general)).toMatch(/^Error: find\/replace/);
  });

  test("the description says which files each kind of chat may edit", () => {
    const d = editFileTool.definition.description;
    expect(d).toMatch(/general chat.*only.*top level/i);
    expect(d).toMatch(/project chat.*only.*project's files/i);
  });

  test("new content must match the file's format", async () => {
    route({ workspace_read: () => ({ file: wsFile({ name: "s.xlsx", format: "xlsx" }), text: "", source: "[]" }) });
    expect(await editFileTool.run({ path: "s.xlsx", content: "a,b" }, general)).toMatch(/^Error: .*sheets/);
    expect(await editFileTool.run({}, general)).toMatch(/^Error: .*path/);
  });
});

describe("read_file", () => {
  test("prefers the stored source unless the file was edited outside ZeeChat", async () => {
    route({ workspace_read: () => ({ file: wsFile(), text: "extracted", source: "# Markdown" }) });
    expect(await readFileTool.run({ path: "report.pdf" }, general)).toBe("# Markdown");
    expect(calls("workspace_read")[0]).toEqual({ scope: { kind: "general" }, path: "report.pdf" });
    route({ workspace_read: () => ({ file: wsFile({ extModified: true }), text: "extracted", source: "# Markdown" }) });
    expect(await readFileTool.run({ path: "report.pdf" }, general)).toBe("extracted");
  });

  test("long text is truncated to 60,000 characters with a note", async () => {
    route({ workspace_read: () => ({ file: wsFile({ hasSource: false }), text: "a".repeat(70_000), source: null }) });
    const out = await readFileTool.run({ path: "big.txt" }, general);
    expect(out.startsWith("a".repeat(60_000) + "\n")).toBe(true);
    expect(out).not.toContain("a".repeat(60_001));
    expect(out).toMatch(/truncated.*60,000 of 70,000/i);
  });
});

describe("list_files", () => {
  test("a general chat lists only the top-level Workspace files (projects stay private)", async () => {
    route({ workspace_list: () => [wsFile()] });
    const out = await listFilesTool.run({}, general);
    expect(calls("workspace_list")[0]).toEqual({ scope: { kind: "general" } });
    expect(out.split("\n")).toEqual(["report.pdf · pdf · 2.0 KB · 2026-11-13 14:05"]);
  });

  test("list_files and read_file tell the model to ask instead of searching", () => {
    const wording =
      "Only use this when the user asks about their files or refers to a file. Never search the user's files to work out what an unclear request means: ask the user instead.";
    expect(listFilesTool.definition.description).toContain(wording);
    expect(readFileTool.definition.description).toContain(wording);
  });

  test("list_files says project files are only listed in that project's chats", () => {
    expect(listFilesTool.definition.description).toMatch(/outside a project.*top level.*project's own chats/i);
  });

  test("a project chat lists its project with project-relative paths", async () => {
    route({ workspace_list: () => [wsFile({ relPath: "The Report/sub/a.md", name: "a.md", format: "md", size: 3 * 1024 * 1024, projectId: "p1" })] });
    const out = await listFilesTool.run({}, inProject);
    expect(calls("workspace_list")[0]).toEqual({ scope: { kind: "project", id: "p1" } });
    expect(out).toBe("sub/a.md · md · 3.0 MB · 2026-11-13 14:05");
  });

  test("a general chat's listing stops at 200 files and says how many more there are", async () => {
    const many = Array.from({ length: 205 }, (_, i) => wsFile({ id: `f${i}`, relPath: `f${i}.md`, name: `f${i}.md`, format: "md" }));
    route({ workspace_list: () => many });
    const lines = (await listFilesTool.run({}, general)).split("\n");
    expect(lines).toHaveLength(201);
    expect(lines[199]).toMatch(/^f199\.md · /);
    expect(lines[200]).toBe("…and 5 more files");
  });

  test("an empty Workspace says so", async () => {
    route({ workspace_list: () => [] });
    expect(await listFilesTool.run({}, general)).toMatch(/no files/i);
  });
});

test("parseFileToolResult ignores anything that isn't a file tool result", () => {
  expect(parseFileToolResult(undefined)).toBeUndefined();
  expect(parseFileToolResult("Error: nope")).toBeUndefined();
  expect(parseFileToolResult('{"ok":false}')).toBeUndefined();
  expect(parseFileToolResult("not json\nmore")).toBeUndefined();
});

test("registry: the four tools follow the workspace switch", () => {
  const names = (s = DEFAULT_SETTINGS, sel?: Parameters<typeof enabledTools>[1]) => enabledTools(s, sel).map((t) => t.definition.name);
  const four = ["create_file", "edit_file", "read_file", "list_files"];
  expect(names()).toEqual(expect.arrayContaining(four));
  const off = structuredClone(DEFAULT_SETTINGS);
  off.tools.workspace.enabled = false;
  expect(names(off).filter((n) => four.includes(n))).toEqual([]);
  expect(names(off, { workspace: true })).toEqual(expect.arrayContaining(four));
});
