// Shared shapes for the per-backend model managers (Settings → Models).

export type ManagerBackend =
  /** Ollama native API: list, pull, delete, copy, load/unload, show. */
  | "ollama"
  /** llama-server started without -m (router mode): list with status, load/unload. */
  | "llamacpp-router"
  /** llama-server with one model (-m): read-only. */
  | "llamacpp-single"
  /** LM Studio REST API v1: list with loaded instances, load/unload. */
  | "lmstudio"
  /** Older LM Studio (/api/v0): read-only listing with state. */
  | "lmstudio-v0"
  /** llama-swap: listing with status + /running launch commands, load (start) / unload / unload all. */
  | "llamaswap";

export interface LoadedState {
  /** Memory the loaded model takes (weights + KV cache + buffers), bytes. */
  sizeBytes?: number;
  /** Part of that in VRAM, bytes. */
  vramBytes?: number;
  /** Context window it was loaded with. */
  contextLength?: number;
  /** ISO time the server unloads it (Ollama keep_alive). */
  expiresAt?: string;
  /** LM Studio instance ids (unload takes one). */
  instanceIds?: string[];
}

export type ModelStatus = "loaded" | "loading" | "unloading" | "unloaded" | "failed";

/** How llama-swap launched a running model (parsed from its `cmd`). */
export interface LaunchDetails {
  /** Raw command line from the llama-swap config. */
  cmd: string;
  /** `-flag value` pairs in order ("" for switches). */
  flags: Array<[string, string]>;
  port?: number;
  modelFile?: string;
  ctxSize?: number;
  cacheTypeK?: string;
  cacheTypeV?: string;
  gpuLayers?: string;
  parallel?: number;
}

export interface ManagedModel {
  id: string;
  sizeBytes?: number;
  /** "8.0B" */
  parameterSize?: string;
  /** "Q4_K_M" */
  quantization?: string;
  family?: string;
  /** Model maximum context (LM Studio). */
  maxContext?: number;
  /** "llm" | "vlm" | "embedding"… (LM Studio). */
  type?: string;
  status?: ModelStatus;
  loaded?: LoadedState;
  /** Display name from the server (llama-swap `name`). */
  name?: string;
  /** The server's own state word when it says more than `status` (llama-swap: "starting", "stopping"…). */
  serverState?: string;
  /** llama-swap: launch command of the running process. */
  launch?: LaunchDetails;
}

export interface LoadOptions {
  /** Ollama keep_alive ("5m", "-1"). */
  keepAlive?: string;
  /** Context window to load with (Ollama num_ctx, LM Studio context_length). */
  contextLength?: number;
  /** LM Studio flash_attention. */
  flashAttention?: boolean;
}

export interface PullProgress {
  status: string;
  /** Bytes done / total across all layers seen so far (undefined before the first layer). */
  completed?: number;
  total?: number;
}

/** Ollama /api/show essentials for the Info drawer and the fit estimator. */
export interface ModelDetails {
  modelfile?: string;
  template?: string;
  parameters?: string;
  license?: string;
  system?: string;
  capabilities?: string[];
  modelInfo?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export interface ModelManager {
  backend: ManagerBackend;
  /** Every model on the server, with its loaded state. */
  list(): Promise<ManagedModel[]>;
  /** Loaded state only (cheap enough to poll every few seconds); key = model id. */
  loaded(): Promise<Map<string, LoadedState>>;
  load?(id: string, opts?: LoadOptions): Promise<void>;
  unload?(model: ManagedModel): Promise<void>;
  /** Unloads every model (llama-swap). */
  unloadAll?(): Promise<void>;
  remove?(id: string): Promise<void>;
  copy?(source: string, destination: string): Promise<void>;
  pull?(name: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void>;
  show?(id: string): Promise<ModelDetails>;
}
