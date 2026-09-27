import { vi } from "vitest";
import type { Conversation, Message } from "./types";

vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  db: { listMessages: vi.fn() },
  fs: { writeTextFile: vi.fn().mockResolvedValue(undefined), appDataDir: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

import { exportMarkdown, exportConversation, buildJsonBundle } from "./export";
import { db, fs } from "./ipc";
import { save } from "@tauri-apps/plugin-dialog";

const conv: Conversation = {
  id: "c1",
  title: "Rust: borrow/checker?",
  createdAt: 0,
  updatedAt: 0,
  providerId: "p",
  modelId: "llama3",
  pinned: false,
  archived: false,
};

const messages: Message[] = [
  { id: "u", conversationId: "c1", role: "user", createdAt: 1, parts: [{ type: "text", text: "explain" }, { type: "file", name: "a.py", mime: "text/x-py", text: "x", size: 1 }] },
  {
    id: "a",
    conversationId: "c1",
    role: "assistant",
    createdAt: 2,
    parts: [
      { type: "reasoning", text: "hmm" },
      { type: "tool_call", id: "t", name: "web_search", args: { query: "rust" }, status: "done", result: "r" },
      { type: "text", text: "Here you go." },
    ],
  },
  { id: "t", conversationId: "c1", role: "tool", createdAt: 3, parts: [{ type: "tool_result", toolCallId: "t", name: "web_search", content: "r" }] },
];

test("exportMarkdown renders title, roles, files, reasoning and tool calls; skips tool messages", () => {
  const md = exportMarkdown(conv, messages);
  expect(md.startsWith("# Rust: borrow/checker?\n")).toBe(true);
  expect(md).toContain("**User:** explain\n\n📎 **a.py**");
  expect(md).toContain("**Assistant:** <details><summary>Reasoning</summary>");
  expect(md).toContain('> 🔧 web_search({"query":"rust"})');
  expect(md).toContain("Here you go.");
  expect(md).not.toContain("📥");
});

test("exportConversation writes markdown to the chosen path with a filesystem-safe name", async () => {
  vi.mocked(db.listMessages).mockResolvedValue(messages);
  vi.mocked(save).mockResolvedValue("C:\\out\\chat.md");
  const path = await exportConversation(conv, "md");
  expect(path).toBe("C:\\out\\chat.md");
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "Rust borrowchecker.md" }));
  expect(fs.writeTextFile).toHaveBeenCalledWith("C:\\out\\chat.md", expect.stringContaining("# Rust"));
});

test("cancelled save dialog returns null without writing", async () => {
  vi.mocked(fs.writeTextFile).mockClear();
  vi.mocked(save).mockResolvedValue(null);
  expect(await exportConversation(conv, "json")).toBeNull();
  expect(fs.writeTextFile).not.toHaveBeenCalled();
});

test("buildJsonBundle collects every conversation with its messages", async () => {
  vi.mocked(db.listMessages).mockResolvedValue(messages);
  const bundle = await buildJsonBundle([conv]);
  expect(bundle).toMatchObject({ app: "ZeeChat", version: 1, conversations: [{ conversation: conv, messages }] });
});
