import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliState } from "./state";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-state-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("CliState tips", () => {
  it("a one-time tip is remembered across runs, and the last model is kept", async () => {
    const a = new CliState(dir);
    await a.load();
    expect(a.tipShown("light-console")).toBe(false);
    await a.setLastModel({ providerId: "p", modelId: "m" });
    await a.markTipShown("light-console");
    const b = new CliState(dir);
    await b.load();
    expect(b.tipShown("light-console")).toBe(true);
    expect(b.lastModel).toEqual({ providerId: "p", modelId: "m" });
  });

  it("a malformed tips list is ignored", async () => {
    await fs.mkdir(path.join(dir, "cli"), { recursive: true });
    await fs.writeFile(path.join(dir, "cli", "state.json"), JSON.stringify({ tipsShown: "nope" }));
    const s = new CliState(dir);
    await s.load();
    expect(s.tipShown("nope")).toBe(false);
  });
});
