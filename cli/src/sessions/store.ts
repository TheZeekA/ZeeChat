// The terminal's saved sessions, read back: list for the picker, load for resume, delete and prune.
// Files are `<data dir>\cli\sessions\<folder hash>\<id>.json` (written by AgentSession.save);
// round 1 and phase 1 wrote them without `schemaVersion`, and those still load as version 1.

import fs from "node:fs";
import path from "node:path";
import { fallbackTitle } from "../../../src/engine/title";
import type { ContextSummary, Message } from "../../../src/engine/types";
import { sessionDir } from "../agent/session";

export const SESSION_SCHEMA_VERSION = 2;

/** Bigger files are skipped, so one runaway file can't stall the picker or exhaust memory. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const PREVIEW_CHARS = 120;

export interface StoredSession {
  schemaVersion: number;
  id: string;
  folder: string;
  createdAt: number;
  updatedAt: number;
  providerId: string;
  modelId: string;
  agent?: string;
  title?: string;
  summary?: ContextSummary;
  compacted?: ContextSummary;
  tokens?: { input: number; output: number };
  messages: Message[];
}

export interface SessionMeta {
  id: string;
  file: string;
  title: string;
  updatedAt: number;
  providerId: string;
  modelId: string;
  agent?: string;
  messageCount: number;
  preview: { user: string; assistant: string };
}

/** Folder of one session's undo snapshots: `<data dir>\cli\snapshots\<folder hash>\<session id>`. */
export function snapshotDir(dataDir: string, folder: string, sessionId: string): string {
  return path.join(dataDir, "cli", "snapshots", path.basename(sessionDir(dataDir, folder)), sessionId);
}

function textOf(m: Message | undefined): string {
  if (!m) return "";
  return m.parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function lastOf(messages: Message[], role: Message["role"]): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return messages[i];
  return undefined;
}

/** Reads and parses one session file; errors name the file only (never the folder path). */
async function readFile(file: string): Promise<StoredSession> {
  const name = path.basename(file);
  const stat = await fs.promises.stat(file);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${name} is larger than 50 MB`);
  let data: unknown;
  try {
    data = JSON.parse(await fs.promises.readFile(file, "utf8"));
  } catch {
    throw new Error(`${name} isn't a readable session file (the JSON is damaged)`);
  }
  if (!data || typeof data !== "object" || typeof (data as StoredSession).id !== "string" || !Array.isArray((data as StoredSession).messages)) {
    throw new Error(`${name} isn't a session file`);
  }
  const s = data as StoredSession;
  return { ...s, schemaVersion: typeof s.schemaVersion === "number" ? s.schemaVersion : 1 };
}

export async function loadSession(file: string): Promise<StoredSession> {
  return readFile(file);
}

/** The sessions saved for `folder`, newest first. A file that can't be read is skipped with a warning. */
export async function listSessions(dataDir: string, folder: string): Promise<{ sessions: SessionMeta[]; warnings: string[] }> {
  const dir = sessionDir(dataDir, folder);
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return { sessions: [], warnings: [] };
  }
  const sessions: SessionMeta[] = [];
  const warnings: string[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const s = await readFile(file);
      const firstUser = s.messages.find((m) => m.role === "user");
      let title = s.title?.trim() || fallbackTitle(textOf(firstUser));
      if (s.schemaVersion > SESSION_SCHEMA_VERSION) title += " (newer version)";
      sessions.push({
        // The file name is the id deletes act on; a copied or hand-edited file may say otherwise inside.
        id: path.basename(file, ".json"),
        file,
        title,
        updatedAt: s.updatedAt,
        providerId: s.providerId,
        modelId: s.modelId,
        ...(s.agent ? { agent: s.agent } : {}),
        messageCount: s.messages.length,
        preview: {
          user: textOf(lastOf(s.messages, "user")).slice(0, PREVIEW_CHARS),
          assistant: textOf(lastOf(s.messages, "assistant")).slice(0, PREVIEW_CHARS),
        },
      });
    } catch (e) {
      warnings.push(`Skipped ${name}: ${e instanceof Error ? e.message.replace(name, "").trim() || "unreadable" : "unreadable"}`);
    }
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return { sessions, warnings };
}

/** Ids shorter than this only match whole (a short prefix would name too many). */
export const MIN_ID_PREFIX = 6;

/** `--session <id>`: the session with exactly this id, else the one id starting with it (6+ characters); "ambiguous" when several do. */
export function findSession(sessions: SessionMeta[], id: string): SessionMeta | "ambiguous" | undefined {
  const exact = sessions.find((s) => s.id === id);
  if (exact) return exact;
  if (id.length < MIN_ID_PREFIX) return undefined;
  const starts = sessions.filter((s) => s.id.startsWith(id));
  return starts.length > 1 ? "ambiguous" : starts[0];
}

/** Removes the session file and its undo snapshots. Missing pieces are fine. */
export async function deleteSession(dataDir: string, folder: string, id: string): Promise<void> {
  // Ids become paths (one of them under a recursive delete): only plain file-name characters pass.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("That isn't a valid session id.");
  await fs.promises.rm(path.join(sessionDir(dataDir, folder), `${id}.json`), { force: true });
  await fs.promises.rm(snapshotDir(dataDir, folder, id), { recursive: true, force: true });
}

/**
 * Deletes the folder's sessions last written more than `keepDays` days before `now`, except the ids
 * in `keep` (the one being resumed). Returns how many went. Goes by each file's modified time (every
 * save rewrites the file), so start never reads and parses every session, and a file with no or a
 * wrong `updatedAt` inside is judged by when it was really written. The id is the file name.
 */
export async function pruneSessions(dataDir: string, folder: string, keepDays: number, keep: Set<string>, now: number = Date.now()): Promise<number> {
  const dir = sessionDir(dataDir, folder);
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return 0;
  }
  const cutoff = now - keepDays * 86_400_000;
  let n = 0;
  for (const name of names) {
    const id = path.basename(name, ".json");
    if (keep.has(id)) continue;
    // A file that can't be looked at, or with an odd name, is left alone rather than stopping the whole prune.
    try {
      const stat = await fs.promises.stat(path.join(dir, name));
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      await deleteSession(dataDir, folder, id);
      n++;
    } catch {
      continue;
    }
  }
  return n;
}
