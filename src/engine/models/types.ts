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
  | "lmstudio-v0";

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

export type ModelStatus = "loaded" | "loading" | "unloaded" | "failed";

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
  remove?(id: string): Promise<void>;
  copy?(source: string, destination: string): Promise<void>;
  pull?(name: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void>;
  show?(id: string): Promise<ModelDetails>;
}
