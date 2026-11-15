import { describe, expect, test } from "vitest";
import { FILE_ACCESS_DENIED, fileAccessGateOn, fileAccessNeed, ownFilePaths } from "./fileAccess";
import { DEFAULT_SETTINGS, mergeSettings } from "./settingsDefaults";
import type { Message } from "./types";

const none = new Set<string>();

describe("fileAccessNeed", () => {
  test("list_files is gated with no paths", () => {
    expect(fileAccessNeed("list_files", {}, none)).toEqual([]);
  });

  test("read_file and edit_file are gated on their path unless this chat made the file", () => {
    expect(fileAccessNeed("read_file", { path: "2026 GST.pdf" }, none)).toEqual(["2026 GST.pdf"]);
    expect(fileAccessNeed("edit_file", { path: " notes.md " }, none)).toEqual(["notes.md"]);
    expect(fileAccessNeed("read_file", { path: "mine.docx" }, new Set(["mine.docx"]))).toBeUndefined();
  });

  test("a call with no usable path is still gated (the tool reports the bad argument itself)", () => {
    expect(fileAccessNeed("read_file", {}, none)).toEqual([]);
  });

  test("create_file is not gated unless a slide pulls in an existing image", () => {
    expect(fileAccessNeed("create_file", { name: "a.md", content: "x" }, none)).toBeUndefined();
    const deck = { title: "T", slides: [{ layout: "image", title: "Pic", image: "logo.png" }, { layout: "title", title: "x" }] };
    expect(fileAccessNeed("create_file", { name: "d.pptx", deck }, none)).toEqual(["logo.png"]);
    expect(fileAccessNeed("create_file", { name: "d.pptx", deck: JSON.stringify(deck) }, none)).toEqual(["logo.png"]);
    expect(fileAccessNeed("create_file", { name: "d.pptx", deck }, new Set(["logo.png"]))).toBeUndefined();
    expect(fileAccessNeed("create_file", { name: "d.pptx", deck: "{not json" }, none)).toBeUndefined();
  });

  test("edit_file of this chat's own deck is gated on a foreign image", () => {
    const deck = { title: "T", slides: [{ layout: "image", title: "Pic", image: "photo.png" }] };
    expect(fileAccessNeed("edit_file", { path: "d.pptx", deck }, new Set(["d.pptx"]))).toEqual(["photo.png"]);
  });

  test("find/replace that adds an image to this chat's own deck is gated on that image", () => {
    const own = new Set(["d.pptx"]);
    const replace = '"layout":"image","image":"secret.png"';
    expect(fileAccessNeed("edit_file", { path: "d.pptx", find: '"layout":"title"', replace }, own)).toEqual(["secret.png"]);
    expect(fileAccessNeed("edit_file", { path: "d.pptx", find: "Old", replace: "New title" }, own)).toBeUndefined();
    expect(fileAccessNeed("edit_file", { path: "d.pptx", find: "x", replace: '"image": "mine.png"' }, new Set(["d.pptx", "mine.png"]))).toBeUndefined();
  });

  test("other tools are never gated", () => {
    expect(fileAccessNeed("web_search", { query: "x" }, none)).toBeUndefined();
    expect(fileAccessNeed("mcp__fs__read_file", { path: "x" }, none)).toBeUndefined();
  });
});

describe("ownFilePaths", () => {
  test("collects relPaths from this chat's create_file / edit_file results", () => {
    const ok = (relPath: string) => `${JSON.stringify({ ok: true, action: "created", fileId: "f", name: relPath, relPath, project: null })}\nCreated.`;
    const history: Message[] = [
      { id: "1", role: "tool", createdAt: 0, parts: [{ type: "tool_result", toolCallId: "a", name: "create_file", content: ok("plan.docx") }] },
      { id: "2", role: "tool", createdAt: 0, parts: [{ type: "tool_result", toolCallId: "b", name: "read_file", content: ok("not-mine.md") }] },
      { id: "3", role: "tool", createdAt: 0, parts: [{ type: "tool_result", toolCallId: "c", name: "edit_file", content: "Error: nope" }] },
      { id: "4", role: "assistant", createdAt: 0, parts: [{ type: "tool_call", id: "d", name: "edit_file", args: {}, status: "done", result: ok("edited.md") }] },
    ] as Message[];
    expect([...ownFilePaths(history)].sort()).toEqual(["edited.md", "plan.docx"]);
  });
});

describe("fileAccessGateOn", () => {
  test("on for a general chat by default; off in a project, when granted, or when the setting is off", () => {
    expect(fileAccessGateOn({}, DEFAULT_SETTINGS)).toBe(true);
    expect(fileAccessGateOn({ projectId: "p1" }, DEFAULT_SETTINGS)).toBe(false);
    expect(fileAccessGateOn({ params: { fileAccess: "allow" } }, DEFAULT_SETTINGS)).toBe(false);
    const off = mergeSettings(DEFAULT_SETTINGS, { tools: { workspace: { askBeforeReading: false } } });
    expect(fileAccessGateOn({}, off)).toBe(false);
  });
});

test("the deny text tells the model to ask instead", () => {
  expect(FILE_ACCESS_DENIED).toBe(
    "Error: The user declined access to their existing files. Don't try again in this reply; if you need something from their files, ask them.",
  );
});
