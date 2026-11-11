import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportMarkdown } from "../../../src/engine/export";
import type { Message } from "../../../src/engine/types";
import type { Decision, PermissionGate } from "../permissions/types";
import { exportFileName, exportSession, type ExportDeps } from "./export";

const NOW = new Date(2026, 10, 12, 9, 0, 0);

describe("exportFileName", () => {
  it("slugs the title", () => {
    expect(exportFileName("Fix login: OAuth!", NOW)).toBe("zeechat-2026-11-12-fix-login-oauth.md");
  });
  it("falls back to session and caps the slug at 40 chars", () => {
    expect(exportFileName(undefined, NOW)).toBe("zeechat-2026-11-12-session.md");
    expect(exportFileName("!!!", NOW)).toBe("zeechat-2026-11-12-session.md");
    const long = exportFileName("word ".repeat(30), NOW);
    expect(long.slice("zeechat-2026-11-12-".length, -3).length).toBeLessThanOrEqual(40);
  });
});

describe("exportSession", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-export-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const msgs: Message[] = [
    { id: "1", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi sk-secret" }] },
    { id: "2", conversationId: "c", role: "assistant", createdAt: 2, parts: [{ type: "text", text: "hello" }] },
  ];
  function deps(answer: Decision, over: Partial<ExportDeps> = {}) {
    const asked: Array<{ file: string; diff: string; tool: string }> = [];
    const gate = {
      askEdit: async (file: string, diff: string, tool: string) => (asked.push({ file, diff, tool }), answer),
    } as unknown as PermissionGate;
    const d: ExportDeps = {
      folder: dir, gate, id: "c", title: "Fix login", createdAt: 1, providerId: "p", modelId: "m",
      messages: msgs, mask: (t) => t.replace(/sk-secret/g, "***"), now: () => NOW, ...over,
    };
    return { d, asked };
  }

  it("export asks like an edit and writes the Markdown", async () => {
    const { d, asked } = deps({ kind: "allow" });
    const note = await exportSession(d);
    const file = path.join(dir, "zeechat-2026-11-12-fix-login.md");
    expect(note).toBe("Exported to zeechat-2026-11-12-fix-login.md.");
    expect(asked).toHaveLength(1);
    expect(asked[0].tool).toBe("write");
    expect(asked[0].file).toBe(file);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# Fix login");
    expect(text).toContain("hi ***");
    expect(text).not.toContain("sk-secret");
    expect(text).toBe(
      exportMarkdown({ id: "c", title: "Fix login", createdAt: 1, updatedAt: NOW.getTime(), providerId: "p", modelId: "m", pinned: false, archived: false }, msgs).replace("sk-secret", "***"),
    );
  });

  it("writes nothing when denied", async () => {
    const { d } = deps({ kind: "deny" });
    expect(await exportSession(d)).toBe("Export cancelled.");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("numbers a name that is taken", async () => {
    fs.writeFileSync(path.join(dir, "zeechat-2026-11-12-fix-login.md"), "old");
    const { d } = deps({ kind: "allow" });
    expect(await exportSession(d)).toBe("Exported to zeechat-2026-11-12-fix-login-2.md.");
    expect(fs.readFileSync(path.join(dir, "zeechat-2026-11-12-fix-login.md"), "utf8")).toBe("old");
  });

  it("says so for an empty session, without asking", async () => {
    const { d, asked } = deps({ kind: "allow" }, { messages: [] });
    expect(await exportSession(d)).toBe("Nothing to export yet.");
    expect(asked).toHaveLength(0);
  });
});
