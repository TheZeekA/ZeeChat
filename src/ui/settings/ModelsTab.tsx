// Settings → Models: what's on the local server, what's loaded (and how much of it is on the GPU),
// whether a model fits in VRAM at its context length, and load/unload/pull/delete/copy actions.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Cpu, Download, Info, Play, RefreshCw, ScanSearch, Square, Trash2, X } from "lucide-react";
import { isLlamaServerProvider } from "../../engine/flavor";
import {
  BACKEND_LABEL,
  createManager,
  isManagedProvider,
  type LaunchDetails,
  type LoadedState,
  type ManagedModel,
  type ModelDetails,
  type ModelManager,
  type PullProgress,
} from "../../engine/models";
import { isLocalUrl } from "../../engine/providers";
import { requestParams } from "../../engine/params";
import type { ProviderConfig } from "../../engine/types";
import { formatBytes, primaryAdapter, usableVram, type GpuInfo } from "../../engine/vram";
import { toAppError } from "../../engine/ipc";
import { cn } from "../../lib/cn";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";
import { FitBadge } from "../models/FitBadge";
import { apiKeyFor, fitFor, loadGpuInfo, loadedVram } from "../models/hooks";
import { ServerTips } from "../models/ServerTips";
import { Switch } from "../common/Switch";
import { slotSupport } from "../../engine/slots";
import { Input, Select } from "./Field";

const POLL_MS = 5000;
/** Ollama reports keep_alive -1 as an expiry centuries away. */
const FOREVER_MS = 365 * 24 * 3600 * 1000;

export function formatCountdown(ms: number): string {
  if (ms <= 0) return "unloading…";
  if (ms >= FOREVER_MS) return "kept loaded";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `unloads in ${h}:${mm}:${ss}` : `unloads in ${mm}:${ss}`;
}

/** "100% GPU" / "45% GPU" / "CPU" from Ollama's size_vram vs size. */
export function gpuShareLabel(l: LoadedState): string | undefined {
  if (!l.sizeBytes || l.vramBytes === undefined) return undefined;
  const pct = Math.round((l.vramBytes / l.sizeBytes) * 100);
  return pct <= 0 ? "CPU" : `${Math.min(100, pct)}% GPU`;
}

function mergeLoaded(models: ManagedModel[], loaded: Map<string, LoadedState>): ManagedModel[] {
  return models.map((m) => {
    const l = loaded.get(m.id);
    if (l) return { ...m, status: "loaded", loaded: l };
    return m.status === "loaded" ? { ...m, status: "unloaded", loaded: undefined } : m;
  });
}

const backendOf = (p: ProviderConfig | undefined) =>
  p?.kind === "ollama" ? "ollama" : p && isLlamaServerProvider(p) ? "llamacpp" : p?.flavor === "lmstudio" ? "lmstudio" : undefined;

/** Enabled OpenAI-compatible providers on a local/LAN URL whose server type wasn't recognised. */
export const unrecognisedLocal = (providers: ProviderConfig[]) =>
  providers.filter((p) => p.enabled && p.kind === "openai" && (!p.flavor || p.flavor === "generic") && isLocalUrl(p.baseUrl));

/** No managed provider: say why, and offer to re-detect local servers whose type wasn't recognised. */
function EmptyState({ providers }: { providers: ProviderConfig[] }) {
  const candidates = unrecognisedLocal(providers);
  const [busy, setBusy] = useState<string>();
  const [result, setResult] = useState<Record<string, string>>({});
  const detect = async (p: ProviderConfig) => {
    setBusy(p.id);
    try {
      await useProviders.getState().refreshModels(p.id);
      const flavor = useProviders.getState().find(p.id)?.flavor;
      setResult((r) => ({
        ...r,
        [p.id]: flavor && flavor !== "generic" ? "" : "Still not recognised as llama.cpp, llama-swap or LM Studio. If you know what it is, set Server type in Providers.",
      }));
    } catch (e) {
      setResult((r) => ({ ...r, [p.id]: toAppError(e).message }));
    } finally {
      setBusy(undefined);
    }
  };
  const one = candidates.length === 1;
  return (
    <div className="flex flex-col items-start gap-3 py-6">
      <p className="text-sm text-secondary">Add an Ollama, llama.cpp, llama-swap or LM Studio provider to manage its models here.</p>
      {candidates.length > 0 && (
        <div className="flex w-full flex-col gap-2 rounded-xl border border-line px-3 py-2.5">
          <p className="text-xs text-secondary">
            {one ? "This local provider's" : "These local providers'"} server type wasn't recognised, so {one ? "it isn't" : "they aren't"} listed here. Detect it
            again, or set <strong>Server type</strong> in Providers.
          </p>
          <ul className="flex flex-col gap-1.5" aria-label="Unrecognised local providers">
            {candidates.map((p) => (
              <li key={p.id} className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-sm text-primary" title={p.baseUrl}>
                    {p.name} <span className="text-xs text-tertiary">{p.baseUrl}</span>
                  </span>
                  <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => void detect(p)}>
                    <ScanSearch className={cn("h-4 w-4", busy === p.id && "animate-pulse")} /> {busy === p.id ? "Detecting…" : "Detect server type"}
                  </Button>
                </div>
                {result[p.id] && <p className="text-xs text-tertiary">{result[p.id]}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Button variant="secondary" size="sm" onClick={() => useUi.getState().openSettings("providers")}>
        Go to Providers
      </Button>
      <ServerTips />
    </div>
  );
}

/** "q8_0", or "q8_0/f16" when K and V differ; undefined when the launch flags don't set a KV-cache type. */
export function kvCacheLabel(l: LaunchDetails): string | undefined {
  if (!l.cacheTypeK && !l.cacheTypeV) return undefined;
  const k = l.cacheTypeK ?? "f16";
  return l.cacheTypeV && l.cacheTypeV !== k ? `${k}/${l.cacheTypeV}` : k;
}

/** "ctx 65,536 · KV q8_0 · ngl 999 · port 6103" from a llama-swap launch command. */
export function launchSummary(l: LaunchDetails): string {
  const kvType = kvCacheLabel(l);
  const kv = kvType ? `KV ${kvType}` : undefined;
  return [
    l.ctxSize ? `ctx ${l.ctxSize.toLocaleString()}` : undefined,
    kv,
    l.gpuLayers ? `ngl ${l.gpuLayers}` : undefined,
    l.parallel && l.parallel > 1 ? `${l.parallel} slots` : undefined,
    l.port ? `port ${l.port}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Info drawer for a running llama-swap model: parsed launch flags and the raw command. */
function LaunchDrawer({ launch }: { launch: LaunchDetails }) {
  return (
    <div className="flex flex-col gap-2">
      {launch.modelFile && <p className="selectable text-xs text-secondary">Model file: {launch.modelFile}</p>}
      {launch.flags.length > 0 && (
        <details open>
          <summary className="cursor-pointer text-xs font-medium text-secondary">Launch flags</summary>
          <table className="selectable mt-1 w-full font-mono text-[11px] text-primary">
            <tbody>
              {launch.flags.map(([flag, value], i) => (
                <tr key={`${flag}-${i}`} className="align-top">
                  <td className="whitespace-nowrap pr-3 text-secondary">{flag}</td>
                  <td className="break-all">{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      <details>
        <summary className="cursor-pointer text-xs font-medium text-secondary">Command</summary>
        <pre className="selectable mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-code p-2 font-mono text-[11px] text-primary">{launch.cmd}</pre>
      </details>
    </div>
  );
}

/** llama.cpp: opt-in per-chat slots whose KV cache is saved to / restored from disk on chat switch. */
function SlotCacheCard({ provider }: { provider: ProviderConfig }) {
  const swap = provider.flavor === "llamaswap";
  const on = useSettings((s) => s.settings.llamacppSlotCache === true);
  const update = useSettings((s) => s.update);
  const support = slotSupport(provider);
  const status = !on || !support ? undefined : !support.supported ? "This server has the /slots endpoint turned off, so nothing is saved." : !support.files ? "Saving is off on this server: start llama-server with --slot-save-path <folder>." : `Active · ${support.total} slot${support.total === 1 ? "" : "s"}`;
  return (
    <div className="flex items-start justify-between gap-4 rounded-xl border border-line px-3 py-2.5">
      <div className="min-w-0">
        <label htmlFor="slot-cache" className="block text-sm font-medium text-primary">
          llama.cpp: save chat cache to disk
        </label>
        <p className="text-xs text-secondary">
          Each chat gets its own server slot; its prompt cache is saved when you switch chats and restored when you come back, so
          long chats don't have to be re-processed. Needs llama-server started with <code>--slot-save-path &lt;folder&gt;</code>
          {swap ? " (in each model's cmd in the llama-swap config; only used while that model is running)" : ""}.
        </p>
        {status && <p className="mt-1 text-xs text-tertiary">{status}</p>}
      </div>
      <Switch id="slot-cache" label="llama.cpp: save chat cache to disk" checked={on} onChange={(v) => void update({ llamacppSlotCache: v })} />
    </div>
  );
}

type Panel = { id: string; mode: "info" | "copy" | "delete" } | null;

/**
 * `kvSetting`: show the KV-cache type picker (Ollama only — its fit estimates need it and the server can't report
 * it). Other servers get a read-only `serverKv` taken from the running model's launch flags, when known.
 */
function GpuCard({ gpu, loadedBytes, kvSetting, serverKv }: { gpu: GpuInfo | undefined; loadedBytes: number; kvSetting: boolean; serverKv?: string }) {
  const kvType = useSettings((s) => s.settings.kvCacheType ?? "f16");
  const update = useSettings((s) => s.update);
  const adapter = primaryAdapter(gpu);
  const free = usableVram(adapter, 0);
  return (
    <div className="flex items-start justify-between gap-4 rounded-xl border border-line px-3 py-2.5">
      <div className="flex min-w-0 items-start gap-2.5">
        <Cpu className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
        <div className="min-w-0">
          {adapter ? (
            <>
              <div className="truncate text-sm font-medium text-primary">{adapter.name}</div>
              <div className="text-xs text-secondary">
                {formatBytes(adapter.dedicatedVram)} VRAM
                {free !== undefined && adapter.dedicatedVram >= 1024 ** 3 ? ` · ${formatBytes(free)} free` : ""}
                {loadedBytes > 0 ? ` · ${formatBytes(loadedBytes)} used by loaded models` : ""}
              </div>
            </>
          ) : (
            <div className="text-sm text-secondary">{gpu ? "No GPU found — models run on the CPU." : "GPU info unavailable."}</div>
          )}
          {gpu?.totalRam ? (
            <div className="text-xs text-tertiary">
              RAM {formatBytes(gpu.totalRam)}
              {gpu.availableRam ? ` · ${formatBytes(gpu.availableRam)} available` : ""}
            </div>
          ) : null}
        </div>
      </div>
      {kvSetting ? (
        <label
          className="flex shrink-0 flex-col items-end gap-1 text-xs text-tertiary"
          title="The KV-cache type your Ollama server uses (OLLAMA_KV_CACHE_TYPE). Ollama can't report it, so set it here for accurate fit estimates."
        >
          KV cache
          <Select
            aria-label="KV cache type"
            className="h-7 py-0 text-xs"
            value={kvType}
            onChange={(e) => void update({ kvCacheType: e.target.value === "f16" ? undefined : (e.target.value as "q8_0" | "q4_0") })}
          >
            <option value="f16">f16</option>
            <option value="q8_0">q8_0</option>
            <option value="q4_0">q4_0</option>
          </Select>
        </label>
      ) : (
        serverKv && (
          <div className="flex shrink-0 flex-col items-end gap-1 text-xs text-tertiary" title="From the running model's launch flags (-ctk / -ctv)">
            KV cache
            <span className="text-sm text-primary">{serverKv}</span>
            <span>from launch flags</span>
          </div>
        )
      )}
    </div>
  );
}

function PullBox({ manager, onDone }: { manager: ModelManager; onDone(): void }) {
  const [name, setName] = useState("");
  const [progress, setProgress] = useState<PullProgress>();
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  const pulling = !!ctrl.current && !!progress;

  const start = async () => {
    const model = name.trim();
    if (!model || ctrl.current) return;
    const c = new AbortController();
    ctrl.current = c;
    setMessage(undefined);
    setProgress({ status: "starting…" });
    try {
      await manager.pull!(model, setProgress, c.signal);
      setMessage({ text: `${model} downloaded.` });
      setName("");
      onDone();
    } catch (e) {
      const err = toAppError(e);
      setMessage(err.kind === "cancelled" || c.signal.aborted ? { text: "Download cancelled. Pulling again resumes where it stopped." } : { text: err.message, error: true });
    } finally {
      ctrl.current = null;
      setProgress(undefined);
    }
  };

  const pct = progress?.total ? Math.min(100, ((progress.completed ?? 0) / progress.total) * 100) : undefined;
  return (
    <div className="rounded-xl border border-line px-3 py-2.5">
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <Input
          aria-label="Model to pull"
          placeholder="Pull a model, e.g. qwen3:8b or hf.co/user/repo:Q4_K_M"
          className="min-w-0 flex-1"
          value={name}
          disabled={pulling}
          onChange={(e) => setName(e.target.value)}
        />
        {pulling ? (
          <Button variant="secondary" size="sm" onClick={() => ctrl.current?.abort()}>
            <X className="h-4 w-4" /> Cancel
          </Button>
        ) : (
          <Button type="submit" variant="primary" size="sm" disabled={!name.trim()}>
            <Download className="h-4 w-4" /> Pull
          </Button>
        )}
      </form>
      {progress && (
        <div className="mt-2">
          <div className="h-1.5 overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === undefined ? undefined : Math.round(pct)}>
            <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${pct ?? 0}%` }} />
          </div>
          <div className="mt-1 flex justify-between gap-2 text-xs text-secondary">
            <span className="truncate">{progress.status}</span>
            {progress.total ? (
              <span className="shrink-0">
                {formatBytes(progress.completed)} / {formatBytes(progress.total)} ({Math.floor(pct ?? 0)}%)
              </span>
            ) : null}
          </div>
        </div>
      )}
      {message && <p className={cn("mt-1.5 text-xs", message.error ? "text-danger" : "text-secondary")}>{message.text}</p>}
    </div>
  );
}

function InfoDrawer({ details }: { details: ModelDetails | undefined }) {
  if (!details) return <p className="text-xs text-tertiary">Loading…</p>;
  const blocks: Array<[string, string | undefined]> = [
    ["Template", details.template],
    ["Parameters", details.parameters],
    ["System prompt", details.system],
    ["Modelfile", details.modelfile],
  ];
  const caps = details.capabilities?.join(", ");
  return (
    <div className="flex flex-col gap-2">
      {caps && <p className="text-xs text-secondary">Capabilities: {caps}</p>}
      {blocks
        .filter(([, v]) => v)
        .map(([title, v]) => (
          <details key={title} open={title !== "Modelfile"}>
            <summary className="cursor-pointer text-xs font-medium text-secondary">{title}</summary>
            <pre className="selectable mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-code p-2 font-mono text-[11px] text-primary">{v}</pre>
          </details>
        ))}
    </div>
  );
}

function CopyForm({ source, onCopy, onCancel }: { source: string; onCopy(dest: string): void; onCancel(): void }) {
  const [dest, setDest] = useState(`${source.split(":")[0]}-copy`);
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dest.trim()) onCopy(dest.trim());
      }}
    >
      <span className="shrink-0 text-xs text-secondary">Copy as</span>
      <Input aria-label="New model name" autoFocus className="h-8 min-w-0 flex-1" value={dest} onChange={(e) => setDest(e.target.value)} />
      <Button type="submit" size="sm" variant="primary" disabled={!dest.trim() || dest.trim() === source}>
        Copy
      </Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

export function ModelsTab() {
  const allProviders = useProviders((s) => s.providers);
  const providers = useMemo(() => allProviders.filter(isManagedProvider), [allProviders]);
  const settings = useSettings((s) => s.settings);
  const [providerId, setProviderId] = useState<string>();
  const provider = providers.find((p) => p.id === providerId) ?? providers[0];

  const [manager, setManager] = useState<ModelManager>();
  const [models, setModels] = useState<ManagedModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [details, setDetails] = useState<Record<string, ModelDetails>>({});
  const [panel, setPanel] = useState<Panel>(null);
  const [gpu, setGpu] = useState<GpuInfo>();
  const [now, setNow] = useState(() => Date.now());

  const providerKey = provider ? `${provider.id}|${provider.baseUrl}|${provider.flavor ?? ""}` : "";

  // Pick the manager for the selected provider (feature detection happens here).
  useEffect(() => {
    if (!provider) return;
    let live = true;
    setManager(undefined);
    setModels([]);
    setDetails({});
    setPanel(null);
    setError(undefined);
    setLoading(true);
    void (async () => {
      try {
        const mgr = await createManager(provider, await apiKeyFor(provider));
        if (!live) return;
        setManager(mgr);
        if (mgr) setModels(await mgr.list());
      } catch (e) {
        if (live) setError(toAppError(e).message);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerKey]);

  useEffect(() => {
    void loadGpuInfo().then(setGpu);
  }, []);

  const refresh = useCallback(async () => {
    if (!manager) return;
    try {
      setModels(await manager.list());
      setError(undefined);
    } catch (e) {
      setError(toAppError(e).message);
    }
  }, [manager]);

  // Loaded state + VRAM budget every 5 s while the tab is visible.
  useEffect(() => {
    if (!manager) return;
    let live = true;
    let running = false;
    const tick = async () => {
      if (running || document.visibilityState !== "visible") return;
      running = true;
      void loadGpuInfo(true).then((g) => live && setGpu(g));
      try {
        if (manager.backend === "ollama") {
          const loaded = await manager.loaded();
          if (live) setModels((ms) => mergeLoaded(ms, loaded));
        } else {
          const list = await manager.list();
          if (live) setModels(list);
        }
      } catch {
        // keep the last state; the next tick retries
      } finally {
        running = false;
      }
    };
    const t = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [manager]);

  // Countdown clock for "unloads in mm:ss".
  const anyExpiry = models.some((m) => m.loaded?.expiresAt);
  useEffect(() => {
    if (!anyExpiry) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyExpiry]);

  // Ollama /api/show for every model (architecture for the fit badge), three at a time.
  const modelIds = models.map((m) => m.id).join("\n");
  useEffect(() => {
    if (!manager?.show) return;
    let live = true;
    const queue = modelIds.split("\n").filter((id) => id && !details[id]);
    const worker = async () => {
      for (let id = queue.shift(); id && live; id = queue.shift()) {
        try {
          const d = await manager.show!(id);
          if (live) setDetails((prev) => ({ ...prev, [id!]: d }));
        } catch {
          // no fit badge for this one
        }
      }
    };
    void Promise.all([worker(), worker(), worker()]);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manager, modelIds]);

  const run = async (id: string, label: string, fn: () => Promise<unknown>, after?: () => Promise<unknown> | void) => {
    setBusy((b) => ({ ...b, [id]: label }));
    setError(undefined);
    try {
      await fn();
      await after?.();
    } catch (e) {
      setError(`${id}: ${toAppError(e).message}`);
    } finally {
      setBusy(({ [id]: _, ...rest }) => rest);
    }
  };

  /** Server-side model list changed: refresh here and in the provider (ModelPicker). */
  const listChanged = async () => {
    await refresh();
    if (provider) await useProviders.getState().refreshModels(provider.id).catch(() => undefined);
  };

  if (!provider) return <EmptyState providers={allProviders} />;

  const loadedBytes = loadedVram(models.flatMap((m) => (m.loaded ? [m.loaded] : [])));
  const kvType = settings.kvCacheType ?? "f16";
  const readOnly = manager && !manager.load && !manager.unload;
  const swap = manager?.backend === "llamaswap";
  // llama-swap: the KV-cache type the running llama-server was started with (read-only in the GPU card).
  const runningLaunch = models.find((m) => m.status === "loaded" && m.launch && kvCacheLabel(m.launch))?.launch;
  const serverKv = runningLaunch ? kvCacheLabel(runningLaunch) : undefined;
  const anyRunning = models.some((m) => m.status === "loaded" || m.status === "loading");

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Select aria-label="Provider" className="min-w-0 flex-1" value={provider.id} onChange={(e) => setProviderId(e.target.value)}>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        {manager?.unloadAll && anyRunning && (
          <Button variant="secondary" size="sm" disabled={!!busy["*"]} onClick={() => void run("*", "Unloading all", () => manager.unloadAll!(), listChanged)}>
            <Square className="h-3.5 w-3.5" /> Unload all
          </Button>
        )}
        <Button variant="icon" size="sm" aria-label="Refresh" title="Refresh" onClick={() => void refresh()} disabled={!manager}>
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
        </Button>
      </div>
      {manager && (
        <p className="-mt-1 text-xs text-tertiary">
          {BACKEND_LABEL[manager.backend]}
          {readOnly &&
            (manager.backend === "llamacpp-single"
              ? " — the model is fixed when the server starts. Start llama-server without -m (router mode) to switch models here."
              : " — update LM Studio for load/unload from ZeeChat.")}
        </p>
      )}

      <GpuCard gpu={gpu} loadedBytes={loadedBytes} kvSetting={manager?.backend === "ollama"} serverKv={serverKv} />
      {isLlamaServerProvider(provider) && <SlotCacheCard provider={provider} />}
      {manager?.pull && <PullBox manager={manager} onDone={() => void listChanged()} />}

      {error && (
        <div role="alert" className="flex items-start justify-between gap-2 rounded-lg border border-red-400/40 bg-red-500/10 px-3 py-2 text-xs text-danger">
          <span className="min-w-0 break-words">{error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setError(undefined)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <ul className="flex flex-col divide-y divide-line rounded-xl border border-line" aria-label="Models">
        {loading && !models.length && <li className="px-3 py-4 text-sm text-tertiary">Loading models…</li>}
        {!loading && manager && !models.length && <li className="px-3 py-4 text-sm text-tertiary">No models on this server yet.</li>}
        {models.map((m) => {
          const cfgModel = provider.models.find((x) => x.id === m.id);
          const { numCtx = 0, keepAlive } = requestParams(provider, m.id, settings);
          const fit = manager?.backend === "ollama" && details[m.id] ? fitFor(details[m.id], m.sizeBytes, numCtx, gpu, loadedBytes, kvType) : undefined;
          const share = m.loaded ? gpuShareLabel(m.loaded) : undefined;
          const expires = m.loaded?.expiresAt ? Date.parse(m.loaded.expiresAt) - now : undefined;
          const meta = [m.parameterSize, m.quantization, m.family, m.sizeBytes ? formatBytes(m.sizeBytes) : undefined].filter(Boolean).join(" · ");
          const action = busy[m.id];
          const open = panel?.id === m.id ? panel.mode : undefined;
          const toggle = (mode: "info" | "copy" | "delete") => setPanel(open === mode ? null : { id: m.id, mode });
          return (
            <li key={m.id} className="px-3 py-2.5">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="selectable truncate text-sm font-medium text-primary" title={m.id}>
                      {cfgModel?.label ?? m.name ?? m.id}
                    </span>
                    {m.status === "loaded" && (
                      <span className="rounded-md border border-emerald-600/40 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600" title="Loaded in memory">
                        {share ?? "Loaded"}
                      </span>
                    )}
                    {m.status === "loading" && (
                      <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-secondary">{m.serverState === "starting" ? "Starting…" : "Loading…"}</span>
                    )}
                    {m.status === "unloading" && <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-secondary">Unloading…</span>}
                    {m.status === "failed" && <span className="rounded-md border border-red-400/40 px-1.5 py-0.5 text-[11px] text-danger">Failed to load</span>}
                    {/* A loaded model shows what it actually uses (the GPU share above), not the estimate. */}
                    {fit && m.status !== "loaded" && <FitBadge fit={fit} nCtx={numCtx} />}
                  </div>
                  {meta && <div className="truncate text-xs text-secondary">{meta}</div>}
                  {m.launch && launchSummary(m.launch) && <div className="truncate text-xs text-tertiary">{launchSummary(m.launch)}</div>}
                  {m.loaded && (m.loaded.contextLength || expires !== undefined || m.loaded.sizeBytes) ? (
                    <div className="text-xs text-tertiary">
                      {[
                        m.loaded.contextLength ? `${m.loaded.contextLength.toLocaleString()} ctx` : undefined,
                        m.loaded.sizeBytes ? `${formatBytes(m.loaded.sizeBytes)} in memory` : undefined,
                        expires !== undefined ? formatCountdown(expires) : undefined,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {action && <span className="mr-1 text-xs text-tertiary">{action}…</span>}
                  {m.status === "loaded" && manager?.unload && (
                    <Button
                      variant="icon"
                      size="sm"
                      aria-label={`Unload ${m.id}`}
                      title="Unload"
                      disabled={!!action}
                      onClick={() => void run(m.id, "Unloading", () => manager.unload!(m), refresh)}
                    >
                      <Square className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {m.status !== "loaded" && m.status !== "loading" && m.status !== "unloading" && manager?.load && (
                    <Button
                      variant="icon"
                      size="sm"
                      aria-label={`Load ${m.id}`}
                      title={
                        manager.backend === "llamacpp-router"
                          ? "Load"
                          : swap
                            ? "Load (llama-swap starts its llama-server and may unload others)"
                            : `Load with ${numCtx.toLocaleString()} tokens of context`
                      }
                      disabled={!!action}
                      onClick={() =>
                        void run(
                          m.id,
                          "Loading",
                          () => manager.load!(m.id, { contextLength: manager.backend === "llamacpp-router" || swap ? undefined : numCtx, keepAlive }),
                          // llama-swap: the provider learns the model's n_ctx once it runs.
                          swap ? listChanged : refresh,
                        )
                      }
                    >
                      <Play className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {(manager?.show || m.launch) && (
                    <Button variant="icon" size="sm" aria-label={`Info for ${m.id}`} title={m.launch ? "Launch flags & command" : "Template & parameters"} aria-expanded={open === "info"} onClick={() => toggle("info")}>
                      <Info className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {manager?.copy && (
                    <Button variant="icon" size="sm" aria-label={`Copy ${m.id}`} title="Copy" disabled={!!action} onClick={() => toggle("copy")}>
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {manager?.remove && (
                    <Button variant="icon" size="sm" aria-label={`Delete ${m.id}`} title="Delete" disabled={!!action} onClick={() => toggle("delete")}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>
              {open === "info" && (
                <div className="mt-2">
                  {m.launch ? <LaunchDrawer launch={m.launch} /> : <InfoDrawer details={details[m.id]} />}
                </div>
              )}
              {open === "copy" && (
                <div className="mt-2">
                  <CopyForm
                    source={m.id}
                    onCancel={() => setPanel(null)}
                    onCopy={(dest) => {
                      setPanel(null);
                      void run(m.id, "Copying", () => manager!.copy!(m.id, dest), listChanged);
                    }}
                  />
                </div>
              )}
              {open === "delete" && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-red-500/10 px-2.5 py-2">
                  <span className="text-xs text-primary">
                    Delete <strong>{m.id}</strong> from the server? {m.sizeBytes ? `This frees ${formatBytes(m.sizeBytes)}.` : ""}
                  </span>
                  <span className="flex shrink-0 gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setPanel(null)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => {
                        setPanel(null);
                        void run(m.id, "Deleting", () => manager!.remove!(m.id), listChanged);
                      }}
                    >
                      Delete
                    </Button>
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <ServerTips backend={backendOf(provider)} />
    </div>
  );
}
