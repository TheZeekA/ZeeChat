// VRAM fit estimator: will a model at a given context length fit on the GPU? Pure; inputs come from
// Ollama `/api/show` model_info (architecture), the model's file size and `gpu_info` (free VRAM).

export type KvCacheType = "f16" | "q8_0" | "q4_0";

/** Bytes per cached element (q8_0/q4_0 include the per-block scale). */
export const KV_BYTES_PER_ELEM: Record<KvCacheType, number> = { f16: 2, q8_0: 1.0625, q4_0: 0.5625 };

export const GIB = 1024 ** 3;
/** Scratch/compute buffers the runtime allocates next to weights and KV cache. */
export const COMPUTE_BUFFER_BYTES = 0.5 * GIB;
/** VRAM the OS, desktop and driver keep for themselves. */
export const OS_OVERHEAD_BYTES = 0.5 * GIB;

export interface ArchInfo {
  arch: string;
  layers: number;
  /** KV heads per layer (the average when the model reports a per-layer array). */
  kvHeads: number;
  keyLength: number;
  valueLength: number;
  /** Set when the model uses sliding-window attention (the estimate is then an upper bound). */
  slidingWindow?: number;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** Reads the KV-relevant hyperparameters from `/api/show` model_info; undefined when they're missing. */
export function archFromModelInfo(info: Record<string, unknown> | undefined): ArchInfo | undefined {
  if (!info) return undefined;
  const arch = info["general.architecture"];
  if (typeof arch !== "string" || !arch) return undefined;
  const k = (key: string) => info[`${arch}.${key}`];
  const layers = num(k("block_count"));
  if (!layers) return undefined;

  const headsRaw = k("attention.head_count");
  const heads = Array.isArray(headsRaw) ? num(Math.max(...headsRaw.map(Number).filter(Number.isFinite))) : num(headsRaw);
  const kvRaw = k("attention.head_count_kv");
  let kvHeads: number | undefined;
  if (Array.isArray(kvRaw)) {
    // Per-layer list (hybrid models): layers listed with 0 KV heads keep no cache, so average them.
    const per = kvRaw.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
    kvHeads = per.length ? num(per.reduce((a, b) => a + b, 0) / per.length) : undefined;
  } else {
    kvHeads = num(kvRaw) ?? heads;
  }
  if (!kvHeads) return undefined;

  const embd = num(k("embedding_length"));
  const fallbackDim = embd && heads ? embd / heads : undefined;
  const keyLength = num(k("attention.key_length")) ?? fallbackDim;
  const valueLength = num(k("attention.value_length")) ?? keyLength;
  if (!keyLength || !valueLength) return undefined;

  const out: ArchInfo = { arch, layers, kvHeads, keyLength, valueLength };
  const sw = num(k("attention.sliding_window"));
  if (sw) out.slidingWindow = sw;
  return out;
}

/** KV cache size: layers × ctx × kv_heads × (key_len + value_len) × bytes/elem (= 2 × … × head_dim when equal). */
export function kvCacheBytes(arch: ArchInfo, nCtx: number, type: KvCacheType = "f16"): number {
  return arch.layers * nCtx * arch.kvHeads * (arch.keyLength + arch.valueLength) * KV_BYTES_PER_ELEM[type];
}

export type FitVerdict = "gpu" | "partial" | "cpu" | "unknown";

export interface FitEstimate {
  weightsBytes: number;
  kvBytes: number;
  overheadBytes: number;
  /** weights + KV + compute buffer + OS overhead. */
  totalBytes: number;
  verdict: FitVerdict;
  /** Share of the model expected on the GPU (0–100), for "partial". */
  gpuPercent?: number;
  /** True with sliding-window attention: the real KV cache is smaller than estimated. */
  upperBound: boolean;
}

export interface FitInput {
  weightsBytes: number;
  arch?: ArchInfo;
  nCtx: number;
  kvType?: KvCacheType;
  /** VRAM available to the model; undefined = unknown (verdict "unknown"). */
  freeVram?: number;
}

export function estimateFit({ weightsBytes, arch, nCtx, kvType = "f16", freeVram }: FitInput): FitEstimate {
  const kvBytes = arch ? kvCacheBytes(arch, nCtx, kvType) : 0;
  const overheadBytes = COMPUTE_BUFFER_BYTES + OS_OVERHEAD_BYTES;
  const totalBytes = weightsBytes + kvBytes + overheadBytes;
  const base = { weightsBytes, kvBytes, overheadBytes, totalBytes, upperBound: !!arch?.slidingWindow };
  if (freeVram === undefined || !(weightsBytes > 0)) return { ...base, verdict: "unknown" };
  if (totalBytes <= freeVram) return { ...base, verdict: "gpu", gpuPercent: 100 };
  // Layers (with their share of the KV cache) are offloaded until the room left after overheads runs out.
  const room = freeVram - overheadBytes;
  const share = room / (weightsBytes + kvBytes);
  const pct = Math.floor(share * 20) * 5; // round down to 5 %
  if (pct < 5) return { ...base, verdict: "cpu", gpuPercent: 0 };
  return { ...base, verdict: "partial", gpuPercent: Math.min(95, pct) };
}

export function fitLabel(f: FitEstimate): string {
  if (f.verdict === "gpu") return "Fits on GPU";
  if (f.verdict === "partial") return `Partial offload (~${f.gpuPercent}% on GPU)`;
  if (f.verdict === "cpu") return "CPU only";
  return "Fit unknown";
}

/** Human-readable size: 4.9 GB / 640 MB (decimal units, like Ollama and LM Studio show). */
export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.max(0, Math.round(n / 1e3))} KB`;
}

export interface GpuAdapter {
  name: string;
  vendorId: number;
  dedicatedVram: number;
  sharedMemory: number;
  budget?: number | null;
  currentUsage?: number | null;
}

export interface GpuInfo {
  adapters: GpuAdapter[];
  totalRam?: number | null;
  availableRam?: number | null;
}

/** The adapter models run on: the one with the most dedicated VRAM (discrete over integrated). */
export function primaryAdapter(info: GpuInfo | undefined): GpuAdapter | undefined {
  if (!info?.adapters.length) return undefined;
  return [...info.adapters].sort((a, b) => b.dedicatedVram - a.dedicatedVram)[0];
}

/**
 * VRAM a model can use: the OS budget left to apps, plus what currently loaded local models occupy
 * (the server evicts them for a new one), capped at the adapter's dedicated VRAM. Integrated GPUs
 * (under 1 GiB dedicated) count as no GPU.
 */
export function usableVram(adapter: GpuAdapter | undefined, loadedVramBytes = 0): number | undefined {
  if (!adapter) return undefined;
  if (adapter.dedicatedVram < GIB) return 0;
  const budget = typeof adapter.budget === "number" ? adapter.budget - (adapter.currentUsage ?? 0) : adapter.dedicatedVram;
  return Math.min(adapter.dedicatedVram, Math.max(0, budget) + loadedVramBytes);
}
