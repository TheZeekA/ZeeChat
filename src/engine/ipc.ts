// Typed wrappers over the Rust commands. Every failure is rethrown as AppError { kind, message }.

import { invoke } from "@tauri-apps/api/core";
import type { Conversation, Message, ProviderConfig, SearchHit } from "./types";

export type AppErrorKind = "network" | "auth" | "db" | "io" | "parse" | "cancelled" | "unknown";

export class AppError extends Error {
  kind: AppErrorKind;
  status?: number;
  constructor(kind: AppErrorKind, message: string, status?: number) {
    super(message);
    this.name = "AppError";
    this.kind = kind;
    this.status = status;
  }
}

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e && typeof e === "object" && "kind" in e && "message" in e) {
    const o = e as { kind: string; message: string };
    return new AppError(o.kind as AppErrorKind, o.message);
  }
  if (e instanceof Error) return new AppError("unknown", e.message);
  return new AppError("unknown", String(e));
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toAppError(e);
  }
}

// Rust stores providers with `models`/`headers` as JSON values; shape matches ProviderConfig.
// Optional fields added in schema v2 (`Conversation.params`, `ProviderConfig.flavor`) are omitted
// by Rust when unset, so they arrive as absent rather than null.
export const db = {
  listConversations: (includeArchived = false) =>
    call<Conversation[]>("list_conversations", { includeArchived }),
  getConversation: (id: string) => call<Conversation>("get_conversation", { id }),
  createConversation: (conversation: Conversation) => call<void>("create_conversation", { conversation }),
  updateConversation: (conversation: Conversation) => call<void>("update_conversation", { conversation }),
  deleteConversation: (id: string) => call<void>("delete_conversation", { id }),
  deleteAllConversations: () => call<void>("delete_all_conversations"),
  /** Every message of the conversation (all branches), oldest first. */
  listMessages: (conversationId: string) => call<Message[]>("list_messages", { conversationId }),
  appendMessage: (message: Message) => call<void>("append_message", { message }),
  updateMessage: (message: Message) => call<void>("update_message", { message }),
  deleteMessagesFrom: (conversationId: string, messageId: string) =>
    call<void>("delete_messages_from", { conversationId, messageId }),
  /** Sets the leaf of the visible branch (`null` clears it). */
  setActiveLeaf: (conversationId: string, leafId: string | null) => call<void>("set_active_leaf", { conversationId, leafId }),
  /** Deletes a message and all its descendants; returns the deleted ids. */
  deleteSubtree: (conversationId: string, messageId: string) => call<string[]>("delete_subtree", { conversationId, messageId }),
  searchConversations: (q: string) => call<SearchHit[]>("search_conversations", { q }),
  getSettings: () => call<Record<string, unknown>>("get_settings"),
  setSettings: (settings: unknown) => call<void>("set_settings", { settings }),
  listProviders: () => call<ProviderConfig[]>("list_providers"),
  upsertProvider: (provider: ProviderConfig) =>
    call<void>("upsert_provider", { provider: { ...provider, headers: provider.headers ?? {} } }),
  deleteProvider: (id: string) => call<void>("delete_provider", { id }),
};

export const secrets = {
  set: (key: string, value: string) => call<void>("set_secret", { key, value }),
  get: (key: string) => call<string | null>("get_secret", { key }),
  delete: (key: string) => call<void>("delete_secret", { key }),
};

export type Extracted =
  | { type: "image"; mime: string; data: string; name: string; size: number }
  | { type: "file"; name: string; mime: string; text: string; size: number };

export const files = {
  extractFile: (path: string) => call<Extracted>("extract_file", { path }),
  extractBytes: (name: string, mime: string, data: string) =>
    call<Extracted>("extract_bytes", { name, mime, data }),
};

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const search = {
  webSearch: (engine: string, query: string, maxResults: number, searxngUrl?: string) =>
    call<SearchResult[]>("web_search", { engine, query, maxResults, searxngUrl: searxngUrl ?? null }),
};

export interface ReadablePage {
  title: string;
  url: string;
  text: string;
}

export const fetch = {
  readable: (url: string) => call<ReadablePage>("fetch_readable", { url }),
};

export interface McpToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface McpToolResult {
  content: string;
  isError: boolean;
}

export const mcp = {
  start: (config: { id: string; name: string; command: string; args: string[]; env: Record<string, string>; cwd?: string }) =>
    call<McpToolDef[]>("mcp_start", { config }),
  listTools: (id: string) => call<McpToolDef[]>("mcp_list_tools", { id }),
  callTool: (id: string, name: string, args: Record<string, unknown>) =>
    call<McpToolResult>("mcp_call_tool", { id, name, args }),
  stop: (id: string) => call<void>("mcp_stop", { id }),
};

export const fs = {
  writeTextFile: (path: string, contents: string) => call<void>("write_text_file", { path, contents }),
  appDataDir: () => call<string>("app_data_dir"),
};

/** Appends a line to %APPDATA%/com.zeechat.app/logs/frontend.log. Never throws. */
export const logs = {
  write: async (line: string) => {
    try {
      await invoke("log_line", { line });
    } catch {
      // logging must never take the app down
    }
  },
};

export interface AppIconResult {
  /** Shortcuts re-pointed at the new icon (pinned taskbar, Start menu, desktop). */
  shortcutsUpdated: number;
  /** All-users shortcuts exist but the UAC prompt was declined or failed. */
  elevationDeclined: boolean;
}

export const appIcon = {
  /** `pngs` are base64 PNGs at several sizes; an empty list restores the built-in icon. */
  apply: (pngs: { size: number; png: string }[]) => call<AppIconResult>("apply_app_icon", { pngs }),
};
