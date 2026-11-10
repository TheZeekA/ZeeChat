import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Gate } from "./gate";
import { PermissionStore } from "./store";
import { denialText, type PromptAnswer, type PromptRequest } from "./types";

let tmp: string;
let folder: string;
let file: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-gate-"));
  folder = path.join(tmp, "proj");
  file = path.join(tmp, "data", "cli", "permissions.json");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function scripted(...answers: PromptAnswer[]) {
  const asked: PromptRequest[] = [];
  const prompt = async (req: PromptRequest): Promise<PromptAnswer> => {
    asked.push(req);
    const a = answers.shift();
    if (!a) throw new Error(`unexpected prompt: ${req.title}`);
    return a;
  };
  return { asked, prompt };
}

async function makeGate(...answers: PromptAnswer[]) {
  const store = new PermissionStore(file);
  await store.load();
  const s = scripted(...answers);
  return { gate: new Gate(folder, store, s.prompt), store, asked: s.asked };
}

const values = (r: PromptRequest) => r.options.map((o) => o.value);

describe("Gate", () => {
  it("session edit approval skips later edit prompts", async () => {
    const { gate, asked } = await makeGate({ option: "session" });
    const a = path.join(folder, "a.ts");
    expect(await gate.askEdit(a, "--- diff a")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "b.ts"), "--- diff b")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "edit", detail: "--- diff a" });
    expect(values(asked[0])).toEqual(["once", "session", "deny"]);
  });

  it("resetSession forgets session edit and MCP approvals but keeps saved shell rules", async () => {
    const { gate, asked } = await makeGate(
      { option: "session" },
      { option: "session" },
      { option: "always" },
      { option: "once" },
      { option: "once" },
    );
    const a = path.join(folder, "a.ts");
    await gate.askEdit(a, "d");
    await gate.askMcp("mcp__srv__x", {});
    await gate.askShell("npm test");
    expect(asked).toHaveLength(3);
    gate.resetSession();
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(3);
    await gate.askEdit(a, "d");
    await gate.askMcp("mcp__srv__x", {});
    expect(asked.map((r) => r.kind)).toEqual(["edit", "mcp", "shell", "edit", "mcp"]);
  });

  it("a folder opened through a junction: an edit at the real path is inside it", async () => {
    const real = path.join(tmp, "real");
    await fs.mkdir(path.join(real, "src"), { recursive: true });
    const link = path.join(tmp, "link");
    await fs.symlink(real, link, "junction");
    const store = new PermissionStore(file);
    await store.load();
    const s = scripted({ option: "session" });
    const gate = new Gate(link, store, s.prompt);
    // Tools pass real paths (paths.resolvePath follows the junction).
    const abs = path.join(await fs.realpath(real), "src", "a.ts");
    expect(await gate.askEdit(abs, "d")).toEqual({ kind: "allow" });
    expect(s.asked[0].title).toBe(`Edit ${path.join("src", "a.ts")}`);
    expect(values(s.asked[0])).toEqual(["once", "session", "deny"]);
    // ...and the session approval covers it from then on.
    expect(await gate.askEdit(path.join(await fs.realpath(real), "b.ts"), "d")).toEqual({ kind: "allow" });
    expect(s.asked).toHaveLength(1);
  });

  it("edit prompt names a file in the folder relative to it, one outside in full", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "once" });
    await gate.askEdit(path.join(folder, "src", "a.ts"), "d");
    const outside = path.join(tmp, "elsewhere.ts");
    await gate.askEdit(outside, "d");
    expect(asked.map((r) => r.title)).toEqual([`Edit ${path.join("src", "a.ts")}`, `Edit ${outside}`]);
  });

  it("allow once edit asks again next time", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "deny" });
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "allow" });
    expect(await gate.askEdit(path.join(folder, "a.ts"), "d")).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(2);
  });

  it("session edit approval does not cover files outside the folder", async () => {
    const { gate, asked } = await makeGate({ option: "session" }, { option: "once" });
    await gate.askEdit(path.join(folder, "a.ts"), "d");
    expect(await gate.askEdit(path.join(tmp, "elsewhere.ts"), "d")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("always shell rule is stored and reused", async () => {
    const { gate, asked } = await makeGate({ option: "always" });
    expect(await gate.askShell("git status && npm test -- --watch=false")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "shell", detail: "git status && npm test -- --watch=false" });
    expect(values(asked[0])).toEqual(["once", "always", "deny"]);

    // Reused in this session without asking...
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(1);

    // ...and by a fresh gate over the persisted file.
    const fresh = new PermissionStore(file);
    await fresh.load();
    expect(fresh.rules(folder)).toEqual(["git status", "npm test"]);
    const s = scripted();
    const g2 = new Gate(folder, fresh, s.prompt);
    expect(await g2.askShell("git status")).toEqual({ kind: "allow" });
    expect(s.asked).toHaveLength(0);
  });

  it("always is not offered for a command that cannot be split, and once does not persist", async () => {
    const { gate, asked, store } = await makeGate({ option: "once" }, { option: "once" });
    expect(await gate.askShell("npm test > out.txt")).toEqual({ kind: "allow" });
    expect(values(asked[0])).toEqual(["once", "deny"]);
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
    expect(store.rules(folder)).toEqual([]);
  });

  it("always is not offered for a one-word rule that would allow a whole runtime", async () => {
    const { gate, asked, store } = await makeGate({ option: "once" }, { option: "once" }, { option: "always" });
    await gate.askShell("node x.js");
    expect(values(asked[0])).toEqual(["once", "deny"]);
    await gate.askShell("git status && node x.js");
    expect(values(asked[1])).toEqual(["once", "deny"]);
    await gate.askShell("npm test");
    expect(values(asked[2])).toEqual(["once", "always", "deny"]);
    expect(store.rules(folder)).toEqual(["npm test"]);
  });

  it("an answer that was not offered is a denial", async () => {
    const { gate } = await makeGate({ option: "always" });
    expect(await gate.askShell("npm test > out.txt")).toEqual({ kind: "deny" });
  });

  it("outside always prompts", async () => {
    const { gate, asked } = await makeGate({ option: "once" }, { option: "once" }, { option: "deny" });
    const p = path.join(tmp, "elsewhere", "x.txt");
    expect(await gate.askOutside("read", p)).toEqual({ kind: "allow" });
    expect(await gate.askOutside("read", p)).toEqual({ kind: "allow" });
    expect(await gate.askOutside("edit", p)).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(3);
    expect(asked[0]).toMatchObject({ kind: "outside" });
    expect(asked[0].detail).toContain(p);
    expect(values(asked[0])).toEqual(["once", "deny"]);
  });

  it("mcp session approval covers that tool only", async () => {
    const { gate, asked } = await makeGate({ option: "session" }, { option: "once" });
    expect(await gate.askMcp("github.search", { q: "x" })).toEqual({ kind: "allow" });
    expect(await gate.askMcp("github.search", { q: "y" })).toEqual({ kind: "allow" });
    expect(await gate.askMcp("github.delete", {})).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
    expect(values(asked[0])).toEqual(["once", "session", "deny"]);
    expect(asked[0].detail).toContain('"q": "x"');
  });

  it("prompts are serialised", async () => {
    const asked: PromptRequest[] = [];
    const resolvers: Array<(a: PromptAnswer) => void> = [];
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, (req) => {
      asked.push(req);
      return new Promise((r) => resolvers.push(r));
    });

    const first = gate.askEdit(path.join(folder, "a.ts"), "d");
    const second = gate.askShell("npm test");
    const third = gate.askEdit(path.join(folder, "b.ts"), "d");
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.map((r) => r.kind)).toEqual(["edit"]);

    resolvers[0]({ option: "session" });
    expect(await first).toEqual({ kind: "allow" });
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.map((r) => r.kind)).toEqual(["edit", "shell"]);

    resolvers[1]({ option: "deny" });
    expect(await second).toEqual({ kind: "deny" });
    // The third ask was queued behind the first, whose answer now covers it.
    expect(await third).toEqual({ kind: "allow" });
    expect(asked).toHaveLength(2);
  });

  it("a prompt that fails does not block later prompts", async () => {
    let n = 0;
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, async () => {
      if (n++ === 0) throw new Error("ui gone");
      return { option: "once" };
    });
    await expect(gate.askShell("npm test")).rejects.toThrow("ui gone");
    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
  });

  it("cancelPending denies the open prompt and the queued asks, then prompts normally again", async () => {
    const asked: PromptRequest[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const store = new PermissionStore(file);
    await store.load();
    const gate = new Gate(folder, store, (req, signal) => {
      asked.push(req);
      signals.push(signal);
      // The first prompt is never answered; later ones are.
      return asked.length > 1 ? Promise.resolve({ option: "once" }) : new Promise<PromptAnswer>(() => {});
    });
    const first = gate.askEdit(path.join(folder, "a.ts"), "d");
    const second = gate.askMcp("mcp__s__t", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toHaveLength(1);

    gate.cancelPending();
    expect(signals[0]?.aborted).toBe(true);
    expect(await first).toEqual({ kind: "deny" });
    expect(await second).toEqual({ kind: "deny" });
    expect(asked).toHaveLength(1); // the queued ask was never shown

    expect(await gate.askShell("npm test")).toEqual({ kind: "allow" });
    expect(asked.map((r) => r.kind)).toEqual(["edit", "shell"]);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("deny reason reaches the model text", async () => {
    const { gate } = await makeGate({ option: "deny", reason: "  use pnpm instead  " }, { option: "deny", reason: "  " });
    const d = await gate.askShell("npm install");
    expect(d).toEqual({ kind: "deny", reason: "use pnpm instead" });
    expect(denialText(d as { reason?: string })).toBe("The user declined this action. Reason: use pnpm instead");
    const e = await gate.askEdit(path.join(folder, "a.ts"), "d");
    expect(e).toEqual({ kind: "deny" });
    expect(denialText(e as { reason?: string })).toBe("The user declined this action.");
  });
});
