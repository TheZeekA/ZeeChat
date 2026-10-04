// llama.cpp slot persistence (opt-in, Settings → Models): every chat runs on a stable server slot
// (`id_slot`), and a slot's KV cache is saved to disk when the user leaves its chat and restored when
// that chat is used again while the slot holds another one, so switching chats doesn't re-process
// the whole prompt. Feature-detected per server; any failure only costs the cache, never the reply.
//
//   GET  {root}/slots                          → 501 (disabled) / 404 (old server) = unsupported
//   GET  {root}/props                          → total_slots
//   POST {root}/slots/{id}?action=save|restore {filename}  → 501 without --slot-save-path
//
// llama-swap runs one llama-server per model: the same endpoints are reached through
// `{root}/upstream/<model>/…`, tracked per model, and only while that model is running (a model that isn't
// gets no `id_slot` and its tracked state is dropped — its process, and so its KV cache, is gone).

import { isLlamaServerProvider } from "./flavor";
import { readAllText, streamRequest } from "./http";
import { llamaServerBase } from "./llamaswap";
import { joinUrl, serverRoot } from "./providers/common";
import { headersFor } from "./providers/openai";
import type { ProviderConfig, Settings } from "./types";

interface ServerSlots {
  /** The llama-server's base URL (server root, or a llama-swap model's upstream URL). */
  base: string;
  supported: boolean;
  total: number;
  /** Save/restore are unavailable (server started without `--slot-save-path`). */
  noFiles?: boolean;
  /** Which chat's cache each slot holds (as far as this session knows). */
  holder: Map<number, string>;
  /** Chats whose cache file was written this session. */
  saved: Set<string>;
  /** Chats whose file (possibly from an earlier session) we already tried to restore. */
  tried: Set<string>;
  /** Chats that ran since their cache was last saved. */
  dirty: Set<string>;
  /** The last save/restore (the next one waits for it). */
  queue: Promise<unknown>;
}

const servers = new Map<string, ServerSlots>();
const detecting = new Map<string, Promise<ServerSlots>>();

const SLOT_TIMEOUT_MS = 5000;
const FILE_TIMEOUT_MS = 120_000;

type SlotCfg = Pick<ProviderConfig, "id" | "baseUrl"> & Partial<Pick<ProviderConfig, "flavor">>;

/** One entry per llama-server: the provider, or (llama-swap) the provider's model. */
const keyOf = (cfg: SlotCfg, modelId?: string) => `${cfg.id}|${serverRoot(cfg.baseUrl)}${cfg.flavor === "llamaswap" ? `|${modelId ?? ""}` : ""}`;

/**
 * The llama-server to talk to for `modelId` (llama-swap: only while it runs; its state is forgotten when it
 * doesn't, as a restarted process starts with empty slots). Undefined = skip.
 */
async function baseFor(cfg: ProviderConfig, apiKey: string | undefined, modelId: string | undefined): Promise<string | undefined> {
  if (cfg.flavor !== "llamaswap") return serverRoot(cfg.baseUrl);
  if (!modelId) return undefined;
  // Fresh: a stale "ready" would send a save/restore that starts a model swapped out moments ago.
  const base = await llamaServerBase(cfg, apiKey, modelId, { fresh: true });
  if (!base) servers.delete(keyOf(cfg, modelId));
  return base;
}

/** Test hook. */
export const __resetSlots = () => {
  servers.clear();
  detecting.clear();
};

/** Whether slot persistence applies to this provider (setting on, llama.cpp server or llama-swap). */
export const slotCacheEnabled = (cfg: Pick<ProviderConfig, "kind" | "flavor">, settings: Pick<Settings, "llamacppSlotCache">) =>
  settings.llamacppSlotCache === true && isLlamaServerProvider(cfg);

/** File name of a chat's saved cache (inside the server's `--slot-save-path`). */
export const slotFileName = (convId: string) => `zeechat-${convId.replace(/[^A-Za-z0-9_-]/g, "_")}.bin`;

/** Stable slot for a chat: FNV-1a hash of its id modulo the server's slot count. */
export function slotIndex(convId: string, total: number): number {
  if (!(total > 1)) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < convId.length; i++) {
    h ^= convId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % Math.floor(total);
}

/** Holder of a slot whose content is unknown (a request without `id_slot` may have used it; never a chat id). */
const UNKNOWN = "(unknown)";

/**
 * A request without `id_slot` (title, summary, compared reply, notebook) went to this server: it may have
 * landed on any slot and replaced its cache. The holders become unknown, so the next request of a chat
 * restores its saved cache, and an unknown slot is never saved under a chat's name.
 */
export function markSlotsUnknown(cfg: SlotCfg, modelId?: string): void {
  const s = servers.get(keyOf(cfg, modelId));
  if (!s?.supported) return;
  for (let i = 0; i < s.total; i++) s.holder.set(i, UNKNOWN);
}

/** A chat's request with `id_slot` just ran: the slot holds that chat again (even after a side request). */
export function claimSlot(cfg: SlotCfg, convId: string, slot: number, modelId?: string): void {
  const s = servers.get(keyOf(cfg, modelId));
  if (s?.supported) s.holder.set(slot, convId);
}

async function call(
  cfg: ProviderConfig,
  apiKey: string | undefined,
  base: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = SLOT_TIMEOUT_MS,
): Promise<{ status: number; text: string } | undefined> {
  try {
    const res = await streamRequest({
      url: joinUrl(base, path),
      method,
      headers: headersFor(cfg, apiKey),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs,
    });
    const text = await readAllText(res.body).catch(() => "");
    return { status: res.status, text };
  } catch {
    return undefined;
  }
}

const ok = (r: { status: number } | undefined) => !!r && r.status >= 200 && r.status < 300;
/** The server can't do this at all (vs. a one-off failure such as a missing file). */
const unsupported = (r: { status: number } | undefined) => !!r && (r.status === 501 || r.status === 404 || r.status === 405);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Detects (once per server) whether `/slots` works and how many slots there are. */
async function detect(cfg: ProviderConfig, apiKey: string | undefined, root: string, key: string): Promise<ServerSlots> {
  const known = servers.get(key);
  if (known) return known;
  let pending = detecting.get(key);
  if (!pending) {
    pending = (async () => {
      const base: ServerSlots = { base: root, supported: false, total: 1, holder: new Map(), saved: new Set(), tried: new Set(), dirty: new Set(), queue: Promise.resolve() };
      const r = await call(cfg, apiKey, root, "GET", "/slots");
      const list = ok(r) ? parseJson(r!.text) : undefined;
      if (Array.isArray(list)) {
        base.supported = true;
        const props = parseJson((await call(cfg, apiKey, root, "GET", "/props"))?.text ?? "") as { total_slots?: unknown } | undefined;
        const total = typeof props?.total_slots === "number" && props.total_slots > 0 ? props.total_slots : list.length;
        base.total = Math.max(1, Math.floor(total || 1));
      }
      // A network failure is not "unsupported": try again next time.
      if (r) servers.set(key, base);
      detecting.delete(key);
      return base;
    })();
    detecting.set(key, pending);
  }
  return pending;
}

async function fileAction(cfg: ProviderConfig, apiKey: string | undefined, s: ServerSlots, slot: number, action: "save" | "restore", convId: string) {
  const run = s.queue.then(() => call(cfg, apiKey, s.base, "POST", `/slots/${slot}?action=${action}`, { filename: slotFileName(convId) }, FILE_TIMEOUT_MS));
  s.queue = run.catch(() => undefined);
  const r = await run;
  if (unsupported(r)) s.noFiles = true;
  return ok(r);
}

async function saveHolder(cfg: ProviderConfig, apiKey: string | undefined, s: ServerSlots, slot: number, convId: string) {
  if (await fileAction(cfg, apiKey, s, slot, "save", convId)) {
    s.saved.add(convId);
    s.dirty.delete(convId);
  }
}

/**
 * Before a request for `convId`: the slot to send as `id_slot` (undefined = slots unsupported; send
 * none). When the slot holds another chat, that chat's cache is saved first (if it ran since its last
 * save) and this chat's saved cache, if any, is restored. `modelId` picks the llama-server behind
 * llama-swap (none while that model isn't running: the request then loads it without a slot).
 */
export async function prepareSlot(cfg: ProviderConfig, apiKey: string | undefined, convId: string, modelId?: string): Promise<number | undefined> {
  const root = await baseFor(cfg, apiKey, modelId);
  if (!root) return undefined;
  const s = await detect(cfg, apiKey, root, keyOf(cfg, modelId));
  if (!s.supported) return undefined;
  const slot = slotIndex(convId, s.total);
  const holder = s.holder.get(slot);
  if (holder !== convId && !s.noFiles) {
    if (holder && s.dirty.has(holder)) await saveHolder(cfg, apiKey, s, slot, holder);
    // A file from an earlier session may exist too: try once per session.
    if (!s.noFiles && (s.saved.has(convId) || !s.tried.has(convId))) {
      s.tried.add(convId);
      await fileAction(cfg, apiKey, s, slot, "restore", convId);
    }
  }
  s.holder.set(slot, convId);
  s.dirty.add(convId);
  return slot;
}

/** The user left `convId`: write its slot's cache to disk (when it still holds that chat and ran since). */
export async function saveSlot(cfg: ProviderConfig, apiKey: string | undefined, convId: string, modelId?: string): Promise<void> {
  const s = servers.get(keyOf(cfg, modelId));
  if (!s?.supported || s.noFiles) return;
  const slot = slotIndex(convId, s.total);
  if (s.holder.get(slot) !== convId || !s.dirty.has(convId)) return;
  // llama-swap: the model may have been swapped out since (its cache is gone; never reload it to save).
  if (!(await baseFor(cfg, apiKey, modelId))) return;
  await saveHolder(cfg, apiKey, s, slot, convId);
}

/**
 * What the server supports, as detected so far (for the settings UI); undefined = not probed yet.
 * llama-swap without `modelId`: the first of its models probed so far.
 */
export function slotSupport(cfg: SlotCfg, modelId?: string): { supported: boolean; files: boolean; total: number } | undefined {
  let s = servers.get(keyOf(cfg, modelId));
  if (!s && cfg.flavor === "llamaswap" && modelId === undefined) {
    const prefix = `${cfg.id}|${serverRoot(cfg.baseUrl)}|`;
    s = [...servers].find(([k]) => k.startsWith(prefix))?.[1];
  }
  return s ? { supported: s.supported, files: s.supported && !s.noFiles, total: s.total } : undefined;
}
