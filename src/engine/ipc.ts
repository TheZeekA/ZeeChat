// Typed wrappers over the Rust commands. Every failure is rethrown as AppError { kind, message }.

import { invoke } from "@tauri-apps/api/core";
import type { Conversation, Message, Project, ProviderConfig, SearchHit } from "./types";
import type { GpuInfo } from "./vram";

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

export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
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
  /** Imports a JSON chat export; returns how many chats were added. */
  importConversations: (path: string) => call<number>("import_conversations", { path }),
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

/** Projects (src-tauri/src/projects.rs). Errors carry a message the user can read ("A project named X already exists"). */
export const projects = {
  /** Most recently used first, with `folderMissing` checked against the disk. */
  list: () => call<Project[]>("project_list"),
  create: (name: string) => call<Project>("project_create", { name }),
  rename: (id: string, name: string) => call<Project>("project_rename", { id, name }),
  /** Deletes its chats and sends its folder to the Recycle Bin. */
  delete: (id: string) => call<void>("project_delete", { id }),
  recreateFolder: (id: string) => call<Project>("project_recreate_folder", { id }),
  /** Marks the project as just used (it moves to the top). */
  touch: (id: string) => call<void>("project_touch", { id }),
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

// ---- knowledge bases (src-tauri/src/kb.rs) ----------------------------------------------

export interface KnowledgeBase {
  id: string;
  name: string;
  embedProviderId: string;
  embedModel: string;
  /** Embedding size, fixed by the first stored vector (null until then / after a reset). */
  dims: number | null;
  /** Temporary KB holding a large chat attachment ("Index instead of pasting"). */
  ephemeral: boolean;
  createdAt: number;
  updatedAt: number;
  docCount: number;
  chunkCount: number;
  embeddedCount: number;
}

export type KbDocumentStatus = "indexing" | "ready" | "error";

export interface KbDocument {
  id: string;
  kbId: string;
  name: string;
  size: number;
  chunkCount: number;
  addedAt: number;
  status: KbDocumentStatus;
  error: string | null;
}

export interface KbChunkText {
  id: number;
  docId: string;
  text: string;
  heading: string | null;
}

export interface KbChunk {
  id: number;
  kbId: string;
  docId: string;
  docName: string;
  heading: string | null;
  text: string;
}

export interface KbHit {
  chunkId: number;
  kbId: string;
  docId: string;
  docName: string;
  heading: string | null;
  text: string;
  ord: number;
  /** Fused (RRF) score. */
  score: number;
  vectorScore: number | null;
  vectorRank: number | null;
  keywordRank: number | null;
}

export const kb = {
  list: (includeEphemeral = false) => call<KnowledgeBase[]>("kb_list", { includeEphemeral }),
  create: (name: string, embedProviderId: string, embedModel: string, ephemeral = false) =>
    call<KnowledgeBase>("kb_create", { name, embedProviderId, embedModel, ephemeral }),
  /** A different provider/model clears every stored vector (the documents need re-embedding). */
  update: (id: string, name: string, embedProviderId: string, embedModel: string) =>
    call<KnowledgeBase>("kb_update", { id, name, embedProviderId, embedModel }),
  resetEmbeddings: (id: string) => call<KnowledgeBase>("kb_reset_embeddings", { id }),
  delete: (id: string) => call<void>("kb_delete", { id }),
  listDocuments: (kbId: string) => call<KbDocument[]>("kb_list_documents", { kbId }),
  deleteDocument: (docId: string) => call<void>("kb_delete_document", { docId }),
  setDocumentStatus: (docId: string, status: KbDocumentStatus, error?: string) =>
    call<void>("kb_set_document_status", { docId, status, error: error ?? null }),
  /** Extracts + chunks a file and stores the chunks without embeddings. */
  prepareDocument: (kbId: string, path: string) => call<{ document: KbDocument; chunks: KbChunkText[] }>("kb_prepare_document", { kbId, path }),
  prepareText: (kbId: string, name: string, text: string) =>
    call<{ document: KbDocument; chunks: KbChunkText[] }>("kb_prepare_text", { kbId, name, text }),
  pendingChunks: (kbId: string, docId?: string) => call<KbChunkText[]>("kb_pending_chunks", { kbId, docId: docId ?? null }),
  storeEmbeddings: (kbId: string, ids: number[], vectors: number[][]) => call<void>("kb_store_embeddings", { kbId, ids, vectors }),
  search: (kbIds: string[], queryVec: number[] | null, queryText: string, k: number) =>
    call<KbHit[]>("kb_search", { kbIds, queryVec, queryText, k }),
  getChunks: (ids: number[]) => call<KbChunk[]>("kb_get_chunks", { ids }),
  conversationList: (conversationId: string) => call<string[]>("kb_conversation_list", { conversationId }),
  conversationSet: (conversationId: string, kbIds: string[]) => call<void>("kb_conversation_set", { conversationId, kbIds }),
};

export const system = {
  /** GPUs (software adapters skipped) with VRAM budget/usage, and physical RAM (Windows; empty elsewhere). */
  gpuInfo: () => call<GpuInfo>("gpu_info"),
};
