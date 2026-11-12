// Conversation export: Markdown for reading (the visible branch), JSON for backup/re-import (every
// branch: messages keep their parentId, the conversation its activeLeafId).

import { save } from "@tauri-apps/plugin-dialog";
import { db, fs, projects } from "./ipc";
import { activePath } from "./tree";
import type { Conversation, Message, Part } from "./types";

function partToMarkdown(p: Part): string {
  switch (p.type) {
    case "text":
      return p.text;
    case "reasoning":
      return `<details><summary>Reasoning</summary>\n\n${p.text}\n\n</details>`;
    case "image":
      return `![${p.name ?? "image"}](data:${p.mime};base64,…)`;
    case "file":
      return `📎 **${p.name}** (${p.mime}, ${p.size} bytes)`;
    case "tool_call":
      return `> 🔧 ${p.name}(${JSON.stringify(p.args)})${p.status === "error" ? " — error" : ""}`;
    case "tool_result":
      return `> 📥 ${p.name}: ${p.content.length > 500 ? `${p.content.slice(0, 500)}…` : p.content}`;
  }
}

export function exportMarkdown(conv: Conversation, messages: Message[]): string {
  const lines: string[] = [`# ${conv.title}`, ""];
  lines.push(`_${new Date(conv.createdAt).toLocaleString()} · ${conv.modelId}_`, "");
  for (const m of messages) {
    if (m.role === "tool") continue; // results are shown under the assistant's tool call
    const who = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "System";
    const body = m.parts.map(partToMarkdown).filter(Boolean).join("\n\n");
    lines.push(`**${who}:** ${body}`, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export interface ExportBundle {
  app: "ZeeChat";
  /** 2 adds `project` (the name of the project a chat belongs to); 1 files are still importable. */
  version: 1 | 2;
  exportedAt: string;
  conversations: Array<{ conversation: Conversation; messages: Message[]; project?: string }>;
}

/** The stored conversation (current active leaf); the given copy when it can't be read. */
async function fresh(conv: Conversation): Promise<Conversation> {
  try {
    return { ...conv, activeLeafId: (await db.getConversation(conv.id)).activeLeafId };
  } catch {
    return conv;
  }
}

/** Project names by id; empty when they can't be read (chats then export without a project). */
async function projectNames(): Promise<Map<string, string>> {
  try {
    return new Map((await projects.list()).map((p) => [p.id, p.name]));
  } catch {
    return new Map();
  }
}

export async function buildJsonBundle(conversations: Conversation[]): Promise<ExportBundle> {
  const names = conversations.some((c) => c.projectId) ? await projectNames() : new Map<string, string>();
  const out: ExportBundle["conversations"] = [];
  for (const c of conversations) {
    const project = c.projectId ? names.get(c.projectId) : undefined;
    out.push({ conversation: await fresh(c), messages: await db.listMessages(c.id), ...(project ? { project } : {}) });
  }
  return { app: "ZeeChat", version: 2, exportedAt: new Date().toISOString(), conversations: out };
}

const safeName = (s: string) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().slice(0, 60) || "chat";

/** Asks where to save, then writes. Returns the path or null if cancelled. */
export async function saveTextAs(suggested: string, contents: string, ext: "md" | "json"): Promise<string | null> {
  const path = await save({
    defaultPath: suggested,
    filters: [{ name: ext === "md" ? "Markdown" : "JSON", extensions: [ext] }],
  });
  if (!path) return null;
  await fs.writeTextFile(path, contents);
  return path;
}

export async function exportConversation(conv: Conversation, format: "md" | "json"): Promise<string | null> {
  let contents: string;
  if (format === "md") {
    const current = await fresh(conv);
    contents = exportMarkdown(current, activePath(await db.listMessages(conv.id), current.activeLeafId));
  } else {
    contents = JSON.stringify(await buildJsonBundle([conv]), null, 2);
  }
  return saveTextAs(`${safeName(conv.title)}.${format}`, contents, format);
}

export async function exportAll(conversations: Conversation[]): Promise<string | null> {
  const bundle = await buildJsonBundle(conversations);
  return saveTextAs(`zeechat-export-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(bundle, null, 2), "json");
}
