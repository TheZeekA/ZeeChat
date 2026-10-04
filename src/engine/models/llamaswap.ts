// llama-swap model management: every configured model with its status (GET /v1/models) merged with the
// running processes and their launch commands (GET /running). Load = any request through the model's
// upstream passthrough (llama-swap starts it; GET /upstream/<id>/health is the cheapest), then poll
// /running until it is ready. Unload: POST /api/models/unload/<id>; unload all: POST /api/models/unload.

import { invalidateRunning, listStatus, modelPath, parseLaunchCmd, runningModels, type SwapListEntry, type SwapRunning } from "../llamaswap";
import type { ProviderConfig } from "../types";
import { getJson, send, str, type Endpoint } from "./common";
import { quantFromName } from "./llamacpp";
import type { ManagedModel, ModelManager, ModelStatus } from "./types";

/** Status from the running process's state, else from the listing's status. */
export function swapStatus(run: SwapRunning | undefined, listed: string | undefined): ModelStatus {
  const state = run?.state;
  if (state === "ready") return "loaded";
  if (state === "starting") return "loading";
  if (state === "stopping") return "unloading";
  if (state === "shutdown" || state === "stopped") return "unloaded";
  if (state) return "loaded"; // unknown but running
  if (listed === "loaded" || listed === "ready") return "loaded";
  if (listed === "loading" || listed === "starting") return "loading";
  if (listed === "stopping" || listed === "unloading") return "unloading";
  return "unloaded";
}

export function parseSwapModels(listing: { data?: unknown } | undefined, running: Map<string, SwapRunning> | undefined): ManagedModel[] {
  const entries = (Array.isArray(listing?.data) ? listing!.data : []) as SwapListEntry[];
  const out: ManagedModel[] = [];
  for (const e of entries) {
    const id = str(e?.id);
    if (!id) continue;
    const run = running?.get(id);
    const listed = listStatus(e);
    const status = swapStatus(run, running ? undefined : listed);
    const m: ManagedModel = { id, status };
    const name = str(e.name);
    if (name && name !== id) m.name = name;
    if (run?.state && run.state !== "ready") m.serverState = run.state;
    if (run?.cmd) {
      const { modelPath: _path, ...launch } = parseLaunchCmd(run.cmd);
      m.launch = launch;
      const q = launch.modelFile ? quantFromName(launch.modelFile) : undefined;
      if (q) m.quantization = q;
    }
    const nCtx = typeof e.meta?.n_ctx === "number" && e.meta.n_ctx > 0 ? e.meta.n_ctx : undefined;
    if (status === "loaded" || status === "loading") {
      const ctx = nCtx ?? m.launch?.ctxSize;
      m.loaded = ctx ? { contextLength: ctx } : {};
    }
    out.push(m);
  }
  return out;
}

export interface SwapManagerOptions {
  /** How long Load waits for the model to become ready (after the start request returned). */
  loadTimeoutMs?: number;
  pollMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function llamaSwapManager(cfg: ProviderConfig, apiKey: string | undefined, ep: Endpoint, opts: SwapManagerOptions = {}): ModelManager {
  const loadTimeoutMs = opts.loadTimeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 1000;
  const list = async () => {
    const [listing, running] = await Promise.all([getJson<{ data?: unknown }>(ep, "/v1/models"), runningModels(cfg, apiKey, { fresh: true })]);
    return parseSwapModels(listing, running);
  };
  const loadedMap = (models: ManagedModel[]) => new Map(models.filter((m) => m.status === "loaded").map((m) => [m.id, m.loaded ?? {}]));
  return {
    backend: "llamaswap",
    list,
    loaded: async () => loadedMap(await list()),
    async load(id) {
      // Any upstream request starts the model; llama-swap answers once its llama-server is up.
      await send(ep, "GET", `/upstream/${modelPath(id)}/health`, undefined, 600_000);
      invalidateRunning(cfg);
      const deadline = Date.now() + loadTimeoutMs;
      for (;;) {
        const state = (await runningModels(cfg, apiKey, { fresh: true }))?.get(id)?.state;
        if (state === "ready") return;
        if (Date.now() >= deadline) throw new Error(`${id} did not become ready (state: ${state ?? "not running"})`);
        await sleep(pollMs);
      }
    },
    async unload(model) {
      try {
        await send(ep, "POST", `/api/models/unload/${modelPath(model.id)}`, undefined, 60_000);
      } finally {
        invalidateRunning(cfg);
      }
    },
    async unloadAll() {
      try {
        await send(ep, "POST", "/api/models/unload", undefined, 60_000);
      } finally {
        invalidateRunning(cfg);
      }
    },
  };
}
