import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunnerDeps } from "../../../src/engine/runner";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { Message } from "../../../src/engine/types";
import { AgentSession, type SessionUi } from "../agent/session";
import type { LoadedConfig } from "../config/load";
import type { HostClient } from "../host/client";
import type { PermissionGate, PromptAnswer, PromptRequest } from "../permissions/types";
import { UNDO_COMMANDS_NOTE } from "./undo";

let tmp: string;
let folder: string;
let dataDir: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-undo-")));
  folder = path.join(tmp, "proj");
  dataDir = path.join(tmp, "data");
  await fs.mkdir(folder);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const config: LoadedConfig = {
  settings: normalizeSettings({}),
  providers: [{ cfg: { id: "p", kind: "openai", name: "P", baseUrl: "https://x", hasApiKey: true, enabled: true, models: [{ id: "m", label: "M" }] }, apiKey: "k" }],
};

const allow: PermissionGate = {
  askEdit: async () => ({ kind: "allow" }),
  askShell: async () => ({ kind: "allow" }),
  askOutside: async () => ({ kind: "allow" }),
  askMcp: async () => ({ kind: "allow" }),
};

const ui: SessionUi = { onAssistant: () => {}, onToolMessage: () => {}, onNotice: () => {} };

/** What one scripted turn does: file changes (through the recorder, like the tools) and commands. */
type Step = { write?: Record<string, string>; commands?: string[]; /** recording after the write failed */ noAfter?: boolean };

/** A session whose turns run `steps` in order instead of a model. */
function make(steps: Step[], snapshots = true) {
  let n = 0;
  let s!: AgentSession;
  const runTurn = async (deps: RunnerDeps): Promise<Message> => {
    const step = steps[n++] ?? {};
    for (const [rel, text] of Object.entries(step.write ?? {})) {
      const abs = path.join(folder, rel);
      await s.snapshots?.before(abs);
      await fs.writeFile(abs, text);
      if (!step.noAfter) await s.snapshots?.after(abs);
    }
    for (const c of step.commands ?? []) s.snapshots?.command(c);
    await s.snapshots?.flush();
    const m: Message = {
      id: `a${n}`,
      conversationId: deps.conv.id,
      role: "assistant",
      createdAt: n,
      parts: [{ type: "text", text: `done ${n}` }],
    };
    deps.onAssistant(m);
    await deps.persist(m);
    return m;
  };
  s = new AgentSession({
    folder,
    config,
    host: {} as HostClient,
    gate: allow,
    shell: { exe: "C:\\nope.exe", name: "PowerShell" },
    model: { providerId: "p", modelId: "m" },
    dataDir,
    runTurn,
    ...(snapshots ? {} : { settings: { snapshots: false } }),
  });
  return s;
}

/** An ask that answers from `answers` in order and keeps the requests. */
function asker(...answers: PromptAnswer["option"][]) {
  const seen: PromptRequest[] = [];
  const ask = async (r: PromptRequest): Promise<PromptAnswer> => {
    seen.push(r);
    return { option: answers.shift() ?? "cancel" };
  };
  return { ask, seen };
}

const read = (rel: string) => fs.readFile(path.join(folder, rel), "utf8");
const exists = (rel: string) => fs.stat(path.join(folder, rel)).then(() => true, () => false);
const userTexts = (s: AgentSession) => s.messages.filter((m) => m.role === "user").map((m) => (m.parts[0] as { text: string }).text);

describe("undo / redo", () => {
  it("undo restores edited and created files and removes the turn", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "original a");
    const s = make([{ write: { "a.txt": "agent a", "b.txt": "agent b" } }]);
    await s.send("first", ui);
    expect(await read("a.txt")).toBe("agent a");
    const { ask, seen } = asker();
    const r = await s.undo(ask);
    expect(seen).toEqual([]);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt", "b.txt"], skipped: [], commands: [], userText: "first" });
    expect(await read("a.txt")).toBe("original a");
    expect(await exists("b.txt")).toBe(false);
    expect(s.messages).toEqual([]);
    await s.dispose();
    // The session file was saved without the turn.
    const dir = (await fs.readdir(path.join(dataDir, "cli", "sessions")))[0];
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "cli", "sessions", dir, `${s.id}.json`), "utf8"));
    expect(saved.messages).toEqual([]);
  });

  it("a file changed by hand since asks; skip keeps the hand edit, restore overwrites, cancel changes nothing", async () => {
    for (const answer of ["skip", "restore", "cancel"] as const) {
      await fs.writeFile(path.join(folder, "a.txt"), "line one\n");
      await fs.rm(path.join(folder, "b.txt"), { force: true });
      const s = make([{ write: { "a.txt": "agent\n", "b.txt": "agent b" } }]);
      await s.send("go", ui);
      await fs.writeFile(path.join(folder, "a.txt"), "hand edit\n");
      const { ask, seen } = asker(answer);
      const r = await s.undo(ask);
      expect(seen).toHaveLength(1);
      expect(seen[0].kind).toBe("undo");
      expect(seen[0].title).toContain("a.txt");
      expect(seen[0].options.map((o) => [o.value, o.label])).toEqual([
        ["restore", "Restore anyway"],
        ["skip", "Skip this file"],
        ["cancel", "Cancel"],
      ]);
      // A unified diff from the hand edit to the original.
      expect(seen[0].detail).toContain("-hand edit");
      expect(seen[0].detail).toContain("+line one");
      if (answer === "cancel") {
        expect(r).toEqual({ kind: "cancelled" });
        expect(await read("a.txt")).toBe("hand edit\n");
        expect(await read("b.txt")).toBe("agent b");
        expect(userTexts(s)).toEqual(["go"]);
      } else {
        expect(await exists("b.txt")).toBe(false);
        expect(s.messages).toEqual([]);
        if (answer === "skip") {
          expect(r).toMatchObject({ kind: "done", restored: ["b.txt"], skipped: ["a.txt"] });
          expect(await read("a.txt")).toBe("hand edit\n");
        } else {
          expect(r).toMatchObject({ kind: "done", restored: ["a.txt", "b.txt"], skipped: [] });
          expect(await read("a.txt")).toBe("line one\n");
        }
      }
      await s.dispose();
    }
  });

  it("a file deleted or replaced by a folder since is skipped and reported, the rest restored", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    await fs.writeFile(path.join(folder, "b.txt"), "b0");
    await fs.writeFile(path.join(folder, "c.txt"), "c0");
    const s = make([{ write: { "a.txt": "a1", "b.txt": "b1", "c.txt": "c1" } }]);
    await s.send("go", ui);
    await fs.rm(path.join(folder, "a.txt"));
    await fs.rm(path.join(folder, "b.txt"));
    await fs.mkdir(path.join(folder, "b.txt"));
    const { ask, seen } = asker();
    const r = await s.undo(ask);
    expect(seen).toEqual([]);
    if (r.kind !== "done") throw new Error(r.kind);
    expect(r.restored).toEqual(["c.txt"]);
    expect(r.failed?.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    expect(r.failed?.[0].reason).toMatch(/deleted/);
    expect(r.failed?.[1].reason).toMatch(/folder/);
    expect(await exists("a.txt")).toBe(false);
    expect((await fs.stat(path.join(folder, "b.txt"))).isDirectory()).toBe(true);
    expect(await read("c.txt")).toBe("c0");
    await s.dispose();
  });

  it("commands run in the turn are listed: 'This turn also ran commands; their effects are not undone'", async () => {
    expect(UNDO_COMMANDS_NOTE).toBe("This turn also ran commands; their effects are not undone");
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    const s = make([{ write: { "a.txt": "a1" }, commands: ["npm install", "git commit -am x"] }]);
    await s.send("go", ui);
    await fs.writeFile(path.join(folder, "a.txt"), "by hand");
    const { ask, seen } = asker("skip");
    const r = await s.undo(ask);
    expect(r).toMatchObject({ kind: "done", commands: ["npm install", "git commit -am x"] });
    // The prompt says so too.
    expect(seen[0].title).toContain(UNDO_COMMANDS_NOTE);
    await s.dispose();
  });

  it("repeated undo walks back; redo re-applies the agent's version; a new send clears redo", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    const s = make([{ write: { "a.txt": "a1" } }, {}, { write: { "a.txt": "a2", "n.txt": "new" } }, { write: { "a.txt": "a4" } }]);
    await s.send("one", ui);
    await s.send("two (no changes)", ui);
    await s.send("three", ui);
    const none = asker();
    let r = await s.undo(none.ask);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt", "n.txt"], userText: "three" });
    expect(await read("a.txt")).toBe("a1");
    expect(userTexts(s)).toEqual(["one", "two (no changes)"]);
    // Walks further back: turn one (and the later turn two) go.
    r = await s.undo(none.ask);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt"], userText: "one" });
    expect(await read("a.txt")).toBe("a0");
    expect(s.messages).toEqual([]);
    expect(await s.undo(none.ask)).toEqual({ kind: "nothing" });

    // Redo puts back turn one and two, then turn three.
    r = await s.redo(none.ask);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt"] });
    expect(await read("a.txt")).toBe("a1");
    expect(userTexts(s)).toEqual(["one", "two (no changes)"]);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    r = await s.redo(none.ask);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt", "n.txt"] });
    expect(await read("a.txt")).toBe("a2");
    expect(await read("n.txt")).toBe("new");
    expect(userTexts(s)).toEqual(["one", "two (no changes)", "three"]);
    expect(none.seen).toEqual([]);
    expect(await s.redo(none.ask)).toEqual({ kind: "nothing" });

    // Redo over a file changed after the undo asks first.
    await s.undo(none.ask);
    await fs.writeFile(path.join(folder, "a.txt"), "hand");
    const c = asker("cancel");
    expect(await s.redo(c.ask)).toEqual({ kind: "cancelled" });
    expect(c.seen[0].kind).toBe("undo");
    expect(await read("a.txt")).toBe("hand");
    expect(userTexts(s)).toEqual(["one", "two (no changes)"]);

    // A new send clears what could be redone.
    await fs.writeFile(path.join(folder, "a.txt"), "a1");
    await s.send("four", ui);
    expect(await s.redo(none.ask)).toEqual({ kind: "nothing" });
    await s.dispose();
  });

  it("drops a summary that covers a removed message", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    const s = make([{}, { write: { "a.txt": "a1" } }]);
    await s.send("one", ui);
    await s.send("two", ui);
    const through = s.messages[s.messages.length - 1].id;
    (s as unknown as { summary: unknown }).summary = { text: "sum", throughId: through, createdAt: 1 };
    await s.undo(asker().ask);
    expect((s as unknown as { summary: unknown }).summary).toBeUndefined();
    await s.redo(asker().ask);
    expect((s as unknown as { summary: unknown }).summary).toMatchObject({ throughId: through });
    await s.dispose();
  });

  it("redo never deletes a file whose state after the turn wasn't recorded", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    const s = make([{ write: { "a.txt": "a1" }, noAfter: true }]);
    await s.send("go", ui);
    const rec = s.snapshots!.turns()[0].files[0];
    expect(rec.afterHash).toBe("");
    expect(rec.afterMissing).toBeUndefined();
    // Unknown "after": undo asks before overwriting what is there.
    const u = asker("restore");
    expect(await s.undo(u.ask)).toMatchObject({ kind: "done", restored: ["a.txt"] });
    expect(u.seen).toHaveLength(1);
    expect(await read("a.txt")).toBe("a0");
    const r = await s.redo(asker().ask);
    if (r.kind !== "done") throw new Error(r.kind);
    expect(r.restored).toEqual([]);
    expect(r.failed).toEqual([{ path: "a.txt", reason: expect.stringMatching(/wasn't saved/) }]);
    expect(await read("a.txt")).toBe("a0");
    expect(userTexts(s)).toEqual(["go"]);
    await s.dispose();
  });

  it("a file the turn left gone is recorded as such, and redo removes it again", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    let s!: AgentSession;
    s = make([{ write: { "a.txt": "a1" } }]);
    await s.send("go", ui);
    // As if the turn ended with the file gone (the recorder read it back missing).
    await fs.rm(path.join(folder, "a.txt"));
    await s.snapshots!.after(path.join(folder, "a.txt"));
    expect(s.snapshots!.turns()[0].files[0]).toMatchObject({ afterHash: "", afterMissing: true });
    expect(await s.undo(asker().ask)).toMatchObject({ kind: "done", restored: ["a.txt"] });
    expect(await read("a.txt")).toBe("a0");
    expect(await s.redo(asker().ask)).toMatchObject({ kind: "done", restored: ["a.txt"] });
    expect(await exists("a.txt")).toBe(false);
    await s.dispose();
  });

  it("a session file that can't be saved after undo or redo is reported", async () => {
    await fs.writeFile(path.join(folder, "a.txt"), "a0");
    const s = make([{ write: { "a.txt": "a1" } }]);
    await s.send("go", ui);
    const dir = path.join(dataDir, "cli", "sessions", (await fs.readdir(path.join(dataDir, "cli", "sessions")))[0]);
    // Drain the background title request and its queued write before replacing the session file.
    await s.dispose();
    // A folder where the session file goes: every save fails.
    await fs.rm(path.join(dir, `${s.id}.json`));
    await fs.mkdir(path.join(dir, `${s.id}.json`));
    await fs.writeFile(path.join(dir, `${s.id}.json`, "x"), "");
    const r = await s.undo(asker().ask);
    expect(r).toMatchObject({ kind: "done", restored: ["a.txt"], saveError: expect.any(String) });
    expect(await s.redo(asker().ask)).toMatchObject({ kind: "done", saveError: expect.any(String) });
    await fs.rm(path.join(dir, `${s.id}.json`), { recursive: true });
    await s.dispose();
  });

  it("snapshots off → kind off", async () => {
    const s = make([{ write: { "a.txt": "x" } }], false);
    await s.send("go", ui);
    expect(await s.undo(asker().ask)).toEqual({ kind: "off" });
    expect(await s.redo(asker().ask)).toEqual({ kind: "off" });
    await s.dispose();
  });

  it("no turn with changes → nothing", async () => {
    const s = make([{}, { commands: ["dir"] }]);
    expect(await s.undo(asker().ask)).toEqual({ kind: "nothing" });
    await s.send("hi", ui);
    await s.send("run dir", ui);
    expect(await s.undo(asker().ask)).toEqual({ kind: "nothing" });
    expect(s.messages).toHaveLength(4);
    await s.dispose();
  });
});
