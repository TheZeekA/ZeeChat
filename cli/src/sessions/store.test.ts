import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "../../../src/engine/types";
import { sessionDir } from "../agent/session";
import { deleteSession, findSession, listSessions, loadSession, pruneSessions, snapshotDir } from "./store";

let dataDir: string;
const folder = "C:\\proj\\demo";

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-store-"));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function msg(id: string, role: "user" | "assistant", text: string): Message {
  return { id, conversationId: "c", role, createdAt: 1, parts: [{ type: "text", text }] };
}

function write(id: string, body: Record<string, unknown> | string): string {
  const dir = sessionDir(dataDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
}

function base(id: string, updatedAt: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    folder,
    createdAt: 1,
    updatedAt,
    providerId: "p",
    modelId: "m",
    messages: [msg("1", "user", "How do I fix login?"), msg("2", "assistant", "Check the token."), msg("3", "user", "x".repeat(200))],
    ...extra,
  };
}

describe("listSessions", () => {
  it("lists v1 and v2 files newest first with title fallback and preview", async () => {
    write("old", base("old", 100));
    write("new", base("new", 200, { schemaVersion: 2, title: "Fix login" }));
    const { sessions, warnings } = await listSessions(dataDir, folder);
    expect(warnings).toEqual([]);
    expect(sessions.map((s) => s.id)).toEqual(["new", "old"]);
    expect(sessions[0].title).toBe("Fix login");
    expect(sessions[1].title).toBe("How do I fix login?");
    expect(sessions[1].messageCount).toBe(3);
    expect(sessions[1].preview.user).toBe("x".repeat(120));
    expect(sessions[1].preview.assistant).toBe("Check the token.");
  });

  it("a corrupt or unreadable file is skipped with one warning", async () => {
    write("bad", "{ not json");
    write("ok", base("ok", 5));
    const { sessions, warnings } = await listSessions(dataDir, folder);
    expect(sessions.map((s) => s.id)).toEqual(["ok"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bad.json");
    expect(warnings[0]).not.toContain(dataDir);
  });

  it("a newer schemaVersion is listed but marked", async () => {
    write("fut", base("fut", 5, { schemaVersion: 3, title: "Future" }));
    const { sessions } = await listSessions(dataDir, folder);
    expect(sessions[0].title).toBe("Future (newer version)");
  });

  it("a missing folder lists nothing", async () => {
    expect(await listSessions(dataDir, folder)).toEqual({ sessions: [], warnings: [] });
  });
});

describe("loadSession", () => {
  it("assumes schemaVersion 1 for old files and throws readably on bad JSON", async () => {
    const f = write("a", base("a", 1));
    expect((await loadSession(f)).schemaVersion).toBe(1);
    const bad = write("b", "{ nope");
    await expect(loadSession(bad)).rejects.toThrow(/b\.json/);
  });
});

function snap(id: string): string {
  const dir = snapshotDir(dataDir, folder, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.json"), "{}");
  return dir;
}

describe("deleteSession and pruneSessions", () => {
  it("snapshotDir uses the session folder's hash", () => {
    expect(snapshotDir(dataDir, folder, "x")).toBe(path.join(dataDir, "cli", "snapshots", path.basename(sessionDir(dataDir, folder)), "x"));
  });

  it("deleteSession removes the file and its snapshots", async () => {
    const f = write("a", base("a", 1));
    const s = snap("a");
    await deleteSession(dataDir, folder, "a");
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(s)).toBe(false);
  });

  it("a file whose inner id differs from its name is deleted by file name", async () => {
    const now = Date.UTC(2026, 10, 12);
    const f = aged(write("real", base("other", now - 100 * 86_400_000)), now - 100 * 86_400_000);
    const s = snap("real");
    expect((await listSessions(dataDir, folder)).sessions[0].id).toBe("real");
    expect(await pruneSessions(dataDir, folder, 90, new Set(), now)).toBe(1);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(s)).toBe(false);
  });

  it("a traversal id throws and deletes nothing", async () => {
    const outside = path.join(dataDir, "cli", "snapshots", "victim");
    fs.mkdirSync(outside, { recursive: true });
    const f = write("a", base("a", 1));
    for (const id of ["..\\..\\victim", "../victim", "..", "a/b", ""]) {
      await expect(deleteSession(dataDir, folder, id)).rejects.toThrow(/valid session id/);
    }
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(f)).toBe(true);
  });

  it("prune deletes sessions older than keep days except the kept ids, with their snapshots", async () => {
    const now = Date.UTC(2026, 10, 12);
    const day = 86_400_000;
    const oldF = aged(write("old", base("old", now - 100 * day)), now - 100 * day);
    const newF = aged(write("new", base("new", now - 10 * day)), now - 10 * day);
    const s = snap("old");
    expect(await pruneSessions(dataDir, folder, 90, new Set(), now)).toBe(1);
    expect(fs.existsSync(oldF)).toBe(false);
    expect(fs.existsSync(s)).toBe(false);
    expect(fs.existsSync(newF)).toBe(true);

    const oldF2 = aged(write("old2", base("old2", now - 100 * day)), now - 100 * day);
    expect(await pruneSessions(dataDir, folder, 90, new Set(["old2"]), now)).toBe(0);
    expect(fs.existsSync(oldF2)).toBe(true);
  });

  it("prune goes by the file's modified time, never its contents", async () => {
    const now = Date.UTC(2026, 10, 12);
    const day = 86_400_000;
    // Recently written, though the file says otherwise (or says nothing): kept.
    const noStamp = { ...base("nostamp", 0) } as Record<string, unknown>;
    delete noStamp.updatedAt;
    const recentA = aged(write("nostamp", noStamp), now - day);
    const recentB = aged(write("saysold", base("saysold", now - 300 * day)), now - day);
    // Not written for 100 days, though it claims to be new, or can't even be parsed: removed.
    const oldA = aged(write("saysnew", base("saysnew", now)), now - 100 * day);
    const oldB = aged(write("damaged", "{ not json"), now - 100 * day);
    expect(await pruneSessions(dataDir, folder, 90, new Set(), now)).toBe(2);
    expect(fs.existsSync(recentA)).toBe(true);
    expect(fs.existsSync(recentB)).toBe(true);
    expect(fs.existsSync(oldA)).toBe(false);
    expect(fs.existsSync(oldB)).toBe(false);
  });

  it("prune leaves a file whose name isn't a valid id alone", async () => {
    const now = Date.UTC(2026, 10, 12);
    const odd = aged(write("odd name", base("x", 1)), now - 100 * 86_400_000);
    expect(await pruneSessions(dataDir, folder, 90, new Set(), now)).toBe(0);
    expect(fs.existsSync(odd)).toBe(true);
  });
});

/** Sets the file's modified time (what prune goes by). */
function aged(file: string, mtimeMs: number): string {
  const t = new Date(mtimeMs);
  fs.utimesSync(file, t, t);
  return file;
}

describe("findSession", () => {
  const meta = (id: string) => ({ id, file: `${id}.json`, title: id, updatedAt: 1, providerId: "p", modelId: "m", messageCount: 1, preview: { user: "", assistant: "" } });
  const all = [meta("abcdef-1111"), meta("abcdef-2222"), meta("zzzzzz-3333"), meta("short")];

  it("takes an exact id, or a unique prefix of 6+ characters", () => {
    expect(findSession(all, "zzzzzz")).toMatchObject({ id: "zzzzzz-3333" });
    expect(findSession(all, "abcdef-1111")).toMatchObject({ id: "abcdef-1111" });
    expect(findSession(all, "short")).toMatchObject({ id: "short" });
  });

  it("is ambiguous for a shared prefix, and finds nothing for short prefixes or strangers", () => {
    expect(findSession(all, "abcdef")).toBe("ambiguous");
    expect(findSession(all, "zzzz")).toBeUndefined();
    expect(findSession(all, "nothing-here")).toBeUndefined();
  });
});
