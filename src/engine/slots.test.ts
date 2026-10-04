import { beforeEach, describe, expect, it } from "vitest";
import { fakeHttpRoutes, jsonBody, type RoutedRequest } from "../test/routes";
import { __resetSlots, claimSlot, prepareSlot, saveSlot, slotCacheEnabled, slotFileName, markSlotsUnknown, slotIndex, slotSupport } from "./slots";
import type { ProviderConfig } from "./types";

const cfg: ProviderConfig = {
  id: "llama",
  kind: "openai",
  name: "llama.cpp",
  baseUrl: "http://localhost:8080/v1",
  hasApiKey: false,
  enabled: true,
  models: [],
  flavor: "llamacpp",
};

const actions = (reqs: RoutedRequest[]) =>
  reqs.filter((r) => r.method === "POST").map((r) => `${r.url.replace("http://localhost:8080", "")} ${JSON.parse(r.body ?? "{}").filename}`);

/** A llama-server with `slots` slots; `files` = whether --slot-save-path is set. */
function server(opts: { slots?: number; files?: boolean; slotsStatus?: number } = {}) {
  const saved = new Set<string>();
  return fakeHttpRoutes((req) => {
    const path = req.url.replace("http://localhost:8080", "");
    if (path === "/slots") return opts.slotsStatus ? { status: opts.slotsStatus, body: "{}" } : jsonBody(Array.from({ length: opts.slots ?? 1 }, (_, id) => ({ id })));
    if (path === "/props") return jsonBody({ total_slots: opts.slots ?? 1 });
    const m = /^\/slots\/(\d+)\?action=(save|restore)$/.exec(path);
    if (m && req.method === "POST") {
      if (opts.files === false) return { status: 501, body: '{"error":{"message":"This server does not support slots action"}}' };
      const file = JSON.parse(req.body ?? "{}").filename as string;
      if (m[2] === "save") {
        saved.add(file);
        return jsonBody({ id_slot: Number(m[1]), filename: file, n_saved: 10 });
      }
      return saved.has(file) ? jsonBody({ id_slot: Number(m[1]), n_restored: 10 }) : { status: 400, body: '{"error":{"message":"Failed to restore"}}' };
    }
    return undefined;
  });
}

beforeEach(() => __resetSlots());

describe("slot helpers", () => {
  it("only applies to llama.cpp with the setting on", () => {
    expect(slotCacheEnabled(cfg, { llamacppSlotCache: true })).toBe(true);
    expect(slotCacheEnabled(cfg, {})).toBe(false);
    expect(slotCacheEnabled({ kind: "openai", flavor: "lmstudio" }, { llamacppSlotCache: true })).toBe(false);
    expect(slotCacheEnabled({ kind: "ollama" }, { llamacppSlotCache: true })).toBe(false);
  });

  it("maps a chat to a stable slot within range", () => {
    expect(slotIndex("abc", 1)).toBe(0);
    const s = slotIndex("conv-123", 4);
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(4);
    expect(slotIndex("conv-123", 4)).toBe(s);
    expect(slotFileName("a/b c")).toBe("zeechat-a_b_c.bin");
  });
});

describe("prepareSlot / saveSlot", () => {
  it("saves the chat being left and restores a chat that comes back to a slot holding another", async () => {
    const reqs = server();
    expect(await prepareSlot(cfg, undefined, "A")).toBe(0);
    // first use of A this session: one restore attempt (no file yet → harmless failure)
    expect(actions(reqs)).toEqual(["/slots/0?action=restore zeechat-A.bin"]);
    expect(slotSupport(cfg)).toEqual({ supported: true, files: true, total: 1 });

    await saveSlot(cfg, undefined, "A"); // user switches to B
    await saveSlot(cfg, undefined, "A"); // nothing ran since: no second save
    expect(await prepareSlot(cfg, undefined, "B")).toBe(0);
    await saveSlot(cfg, undefined, "B");
    reqs.length = 0;

    expect(await prepareSlot(cfg, undefined, "A")).toBe(0);
    expect(actions(reqs)).toEqual(["/slots/0?action=restore zeechat-A.bin"]);
    // the same chat again: the slot already holds it
    reqs.length = 0;
    await prepareSlot(cfg, undefined, "A");
    expect(actions(reqs)).toEqual([]);
  });

  it("saves an unsaved holder before restoring over it", async () => {
    const reqs = server();
    await prepareSlot(cfg, undefined, "A");
    await saveSlot(cfg, undefined, "A");
    await prepareSlot(cfg, undefined, "B"); // B runs; never saved (no switch event)
    reqs.length = 0;
    await prepareSlot(cfg, undefined, "A");
    expect(actions(reqs)).toEqual(["/slots/0?action=save zeechat-B.bin", "/slots/0?action=restore zeechat-A.bin"]);
  });

  it("after a request without id_slot the holder is unknown: no save under the chat's name, its cache is restored next", async () => {
    const reqs = server();
    await prepareSlot(cfg, undefined, "A");
    await saveSlot(cfg, undefined, "A");
    await prepareSlot(cfg, undefined, "A"); // A runs again (dirty)
    markSlotsUnknown(cfg); // e.g. a title request on the same server
    reqs.length = 0;
    await saveSlot(cfg, undefined, "A");
    expect(actions(reqs)).toEqual([]);
    await prepareSlot(cfg, undefined, "A");
    expect(actions(reqs)).toEqual(["/slots/0?action=restore zeechat-A.bin"]);
    // The chat's own reply (with id_slot) after a side request claims the slot back.
    markSlotsUnknown(cfg);
    claimSlot(cfg, "A", 0);
    reqs.length = 0;
    await saveSlot(cfg, undefined, "A");
    expect(actions(reqs)).toEqual(["/slots/0?action=save zeechat-A.bin"]);
  });

  it("uses total_slots from /props and sends nothing when /slots is unsupported", async () => {
    let reqs = server({ slots: 4 });
    const slot = await prepareSlot(cfg, undefined, "conv-123");
    expect(slot).toBe(slotIndex("conv-123", 4));

    __resetSlots();
    reqs = server({ slotsStatus: 501 });
    expect(await prepareSlot(cfg, undefined, "A")).toBeUndefined();
    await prepareSlot(cfg, undefined, "B");
    // detected once, then cached
    expect(reqs.filter((r) => r.url.endsWith("/slots"))).toHaveLength(1);
    expect(slotSupport(cfg)).toMatchObject({ supported: false });
  });

  it("without --slot-save-path: keeps the stable slot, stops trying save/restore", async () => {
    const reqs = server({ files: false });
    expect(await prepareSlot(cfg, undefined, "A")).toBe(0);
    await saveSlot(cfg, undefined, "A");
    await prepareSlot(cfg, undefined, "B");
    expect(actions(reqs)).toEqual(["/slots/0?action=restore zeechat-A.bin"]);
    expect(slotSupport(cfg)).toEqual({ supported: true, files: false, total: 1 });
  });
});
