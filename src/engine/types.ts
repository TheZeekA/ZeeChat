// Domain model shared by the engine, stores and UI. Mirrors the Rust structs in src-tauri/src/db.rs.

export type ProviderKind = "openai" | "ollama" | "anthropic" | "gemini";

/**
 * Which server sits behind an OpenAI-compatible (`kind: "openai"`) provider. Non-standard sampler
 * fields are only sent to `llamacpp` and `llamaswap` (llama-swap proxying llama-server instances; see
 * isLlamaServer) and the subset LM Studio accepts to `lmstudio`; `generic`
 * (hosted APIs, unknown servers) gets standard Chat Completions fields only.
 */
export type ProviderFlavor = "llamacpp" | "llamaswap" | "lmstudio" | "generic";

/** Thinking control: off/on, or an effort level ("low" | "medium" | "high" | model-defined). */
export type ThinkSetting = boolean | string;

export type ResponseFormat = { type: "json" } | { type: "json_schema"; schema: Record<string, unknown> };

/**
 * Generation parameters. The same shape is used at every level (model-card preset, global settings,
 * per model, per chat); `resolveParams()` merges them, later levels winning. Absent = inherit.
 */
export interface GenParams {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stop?: string[];
  maxTokens?: number;
  /** Context window to request (Ollama `num_ctx`); for other providers informational only. */
  numCtx?: number;
  /** Ollama `keep_alive` ("5m", "1h", "-1" = forever, "0" = unload right away). */
  keepAlive?: string;
  think?: ThinkSetting;
  /**
   * Most thinking tokens per request. Gemini: `thinkingConfig.thinkingBudget` (0 = no thinking). Local
   * servers: the runner ends the thinking once it passes this ("Answer now"); see reasoningBudgetSupported.
   */
  reasoningBudget?: number;
  // llama.cpp only
  dryMultiplier?: number;
  dryBase?: number;
  dryAllowedLength?: number;
  xtcProbability?: number;
  xtcThreshold?: number;
  topNSigma?: number;
  responseFormat?: ResponseFormat;
}

export interface ModelInfo {
  id: string;
  label?: string;
  vision?: boolean;
  tools?: boolean;
  /** Supports a native "thinking" mode (Ollama `think`). Undefined = unknown, treated as unsupported. */
  reasoning?: boolean;
  contextLength?: number;
  /** Effort levels the model accepts for `think` (Ollama `/api/show` → `thinking.values`). */
  thinkLevels?: string[];
  /** Size of the weights on disk, when the server reports it. */
  sizeBytes?: number;
  /**
   * Seen in a reply: with thinking switched off the model still thought (true) or didn't (false). Learned by
   * ZeeChat, not reported by the server; undefined = not seen yet.
   */
  ignoresThinkOff?: boolean;
  /** User's per-model generation overrides (Model settings dialog). */
  params?: GenParams;
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  enabled: boolean;
  models: ModelInfo[];
  headers?: Record<string, string>;
  /** Only meaningful for `kind: "openai"`; undefined = not detected yet (treated as generic). */
  flavor?: ProviderFlavor;
}

/**
 * What happens when a conversation no longer fits the context window: `truncate` drops the oldest
 * turns (in chunks, so the kept prefix stays stable for the server's prompt cache), `summarize`
 * replaces them with a model-written summary, `stop` refuses to send.
 */
export type OverflowPolicy = "truncate" | "summarize" | "stop";

/** Stable summary of the messages left out by the `summarize` overflow policy. */
export interface ContextSummary {
  text: string;
  /** Id of the last message the summary covers (everything dropped up to and including it). */
  throughId: string;
  createdAt: number;
}

/**
 * Per-chat settings stored in `conversations.params` (JSON): generation overrides plus chat-level
 * options. Later phases add more (tool selection…) to this same object.
 */
export interface ConversationParams extends GenParams {
  /** Overrides `settings.generation.overflow` for this chat. */
  overflow?: OverflowPolicy;
  /** Cached summary for the `summarize` policy; replaced only when more messages overflow. */
  contextSummary?: ContextSummary;
  /** "Show token confidence": request logprobs (Ollama / OpenAI-compatible providers only). */
  logprobs?: boolean;
  /** Per-chat tool selection (Tools popover); absent keys follow the global defaults. */
  tools?: ToolSelection;
  /** "Allow for this chat": the model may read existing Workspace files here without asking. */
  fileAccess?: "allow";
  /** Compare mode: extra models that also answer every message (Phase 9). */
  compare?: { providerId: string; modelId: string }[];
}

/**
 * Which tools are on: built-ins by key, MCP servers by server id (all of a server's tools at once).
 * Used as a per-chat override over `Settings.tools` (absent = inherit).
 */
export interface ToolSelection {
  webSearch?: boolean;
  fetchUrl?: boolean;
  datetime?: boolean;
  calculator?: boolean;
  workspace?: boolean;
  mcp?: Record<string, boolean>;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId: string;
  modelId: string;
  systemPrompt?: string;
  pinned: boolean;
  archived: boolean;
  /** Per-chat overrides (Chat settings panel). */
  params?: ConversationParams;
  /** Leaf of the visible branch of the message tree (schema v3). Read-only here: set via `db.setActiveLeaf`. */
  activeLeafId?: string;
  /** Project this chat belongs to (schema v6). */
  projectId?: string;
}

/** A project: a top-level Workspace folder plus the chats that work in it (mirrors Rust `projects::Project`). */
export interface Project {
  id: string;
  /** Display name (the user's text). */
  name: string;
  /** The folder's name under the Workspace root (the sanitized name). */
  folder: string;
  createdAt: number;
  updatedAt: number;
  /** The folder is not on disk (deleted or moved by hand). */
  folderMissing: boolean;
}

/** Where a file tool works: a project's folder, or the Workspace root (mirrors Rust `workspace::Scope`). */
export type Scope = { kind: "general" } | { kind: "project"; id: string };

/** One indexed Workspace file (mirrors Rust `workspace::WsFile`). `relPath` is relative to the Workspace root. */
export interface WsFile {
  id: string;
  projectId?: string | null;
  relPath: string;
  name: string;
  /** The file's extension, lower case ("" when it has none). */
  format: string;
  size: number;
  mtime: number;
  /** The file changed on disk since ZeeChat last wrote it (edited by hand). */
  extModified: boolean;
  hasSource: boolean;
  conversationId?: string | null;
  /** "agent" (written by a file tool) or "user" (put there by hand). */
  origin: string;
  createdAt: number;
  updatedAt: number;
}

/** A file's index row, its extracted text, and its stored source (Markdown / JSON / SVG) when it has one. */
export interface WsRead {
  file: WsFile;
  text: string;
  source?: string | null;
}

export type Role = "system" | "user" | "assistant" | "tool";

/** `skipped`: not run because it repeated a lookup already made in the turn (the model got a notice instead). */
/** `waiting`: a file call held until the user answers "may the model look at your files?". */
export type ToolCallStatus = "pending" | "waiting" | "running" | "done" | "error" | "skipped";

/** One generated token and its log-probability, with the top alternatives the server reported. */
export interface TokenProb {
  t: string;
  lp: number;
  top?: { t: string; lp: number }[];
}

export type Part =
  | {
      type: "text";
      text: string;
      /** Gemini thought signature attached to this text; sent back unchanged in later turns. */
      signature?: string;
      /** Token log-probabilities ("Show token confidence"); they spell `text` from `tokensStart`. */
      tokens?: TokenProb[];
      /** Character offset in `text` where `tokens` start (prefill / untracked text before it). Default 0. */
      tokensStart?: number;
      /** Tokens stop before the end of `text` (cap reached or the stream could not be aligned). */
      tokensTruncated?: boolean;
    }
  | { type: "reasoning"; text: string; durationMs?: number }
  | { type: "image"; mime: string; data: string; name?: string }
  | { type: "file"; name: string; mime: string; text: string; size: number }
  | {
      type: "tool_call";
      id: string;
      name: string;
      args: Record<string, unknown>;
      status: ToolCallStatus;
      result?: string;
      /** Gemini thought signature of this function call; must be sent back unchanged or Gemini 3 rejects the turn. */
      signature?: string;
    }
  | { type: "tool_result"; toolCallId: string; name: string; content: string; isError?: boolean };

export interface MessageMeta {
  model?: string;
  provider?: string;
  tokensIn?: number;
  tokensOut?: number;
  finishReason?: string;
  durationMs?: number;
  /** Time from request start to the first streamed token. */
  firstTokenMs?: number;
  /** Output tokens per second over the generation phase (provider-measured when reported). */
  tokensPerSecond?: number;
  /** Prompt processing time reported by the server (Ollama prompt_eval_duration, llama.cpp prompt_ms). */
  promptMs?: number;
  /** Prompt tokens processed per second (excludes tokens reused from the cache). */
  promptTokensPerSecond?: number;
  /** Prompt tokens reused from the server's cache (llama.cpp cache_n, Ollama, OpenAI cached_tokens). */
  cachedTokens?: number;
  /** Time the server spent loading the model for this reply (Ollama load_duration). */
  loadMs?: number;
  /** True when tokensOut was estimated from text length (provider sent no usage). */
  tokensEstimated?: boolean;
  error?: string;
  notices?: string[];
  /** "Keep in context": never dropped by the overflow policy. */
  pinned?: boolean;
  /** Earlier messages left out (or summarised) to fit the context window for this reply. */
  contextDropped?: number;
  /** Our token estimate of the prompt that `tokensIn` measured (calibrates later estimates). */
  promptEstimate?: number;
  /** Knowledge-base excerpts given to the model for this reply (cited as [n]). */
  sources?: KbSource[];
  /** Estimated tokens of those excerpts (the context meter's "Knowledge" slice). */
  retrievedTokens?: number;
  /** Compare mode: the replies of one compare send share this id. */
  compareGroup?: string;
  /** Compare mode: "Keep this one" was picked for this reply (its group shows as normal branches). */
  compareKept?: boolean;
}

/** One retrieved excerpt, as cited in a reply. */
export interface KbSource {
  n: number;
  doc: string;
  heading?: string;
  kbId: string;
  chunkId: number;
  score: number;
}

export interface Message {
  id: string;
  conversationId: string;
  role: Role;
  parts: Part[];
  createdAt: number;
  parentId?: string;
  meta?: MessageMeta;
}

export interface SearchHit {
  conversationId: string;
  title: string;
  snippet: string;
}

export type SearchEngine = "ddg" | "brave" | "tavily" | "searxng";

/** An MCP (Model Context Protocol) server launched over stdio. */
export interface McpServerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  /**
   * Environment for the process. Persisted settings keep this empty: the values (often tokens)
   * live in Credential Manager under `mcp-env:<id>` and are filled in when the server starts.
   */
  env: Record<string, string>;
  /** Names of the variables stored in Credential Manager (for display; values are not here). */
  envKeys?: string[];
  cwd?: string;
  enabled: boolean;
}

export interface Settings {
  theme: "system" | "light" | "dark";
  defaultProviderId?: string;
  defaultModelId?: string;
  customInstructions: string;
  sendWithEnter: boolean;
  tools: {
    webSearch: { enabled: boolean; engine: SearchEngine; searxngUrl: string };
    fetchUrl: { enabled: boolean };
    datetime: { enabled: boolean };
    calculator: { enabled: boolean };
    /** create_file, edit_file, read_file and list_files (files in the Workspace). */
    /** `askBeforeReading`: a chat outside a project asks before it reads existing files. */
    workspace: { enabled: boolean; askBeforeReading: boolean };
    /** Default on/off per MCP server id for new chats (absent = on while the server runs). */
    mcp?: Record<string, boolean>;
  };
  /** Global generation defaults (between the model-card preset and per-model overrides). */
  generation: GenParams & {
    /** Show reasoning; also the default think on/off for models that support thinking. */
    streamReasoning: boolean;
    /** num_ctx requested when neither the model nor the chat sets one (capped at the model's maximum). */
    defaultNumCtx: number;
    /** Apply recommended model-card sampler presets (presets.ts). */
    usePresets: boolean;
    /** Default overflow policy (chats may override it). */
    overflow: OverflowPolicy;
    /**
     * Temperature for the rounds that follow a tool result, local providers only, unless the chat pins
     * its own temperature (never raises the resolved one). Unset = 0.3; null = off.
     */
    toolTemperature?: number | null;
  };
  mcpServers: McpServerConfig[];
  /**
   * Model for background tasks (chat titles, context summaries). Unset = the chat's own model.
   * Falls back to the chat's model when the provider/model no longer exists.
   */
  utilityModel?: { providerId: string; modelId: string };
  /** Windows app icon picked in Settings → General (applied by the `apply_app_icon` command). */
  appIcon: { variant: "classic" | "light" | "symbol"; color: string };
  /** Load an Ollama model as soon as it is picked (fire-and-forget warm-up). Unset = on. */
  preloadOnSelect?: boolean;
  /** KV cache type the local server is configured with (OLLAMA_KV_CACHE_TYPE / -ctk), for VRAM estimates. Unset = f16. */
  kvCacheType?: "f16" | "q8_0" | "q4_0";
  /** Knowledge bases (Settings → Knowledge). */
  knowledge: KnowledgeSettings;
  /**
   * llama.cpp: give each chat a stable server slot and save/restore its KV cache to disk on chat switch
   * (`/slots` save/restore; needs `--slot-save-path`). Opt-in.
   */
  llamacppSlotCache?: boolean;
  /** Voice input and read aloud (Settings → Voice). */
  voice: VoiceSettings;
}

/** How the transcription server is called: OpenAI `{base}/audio/transcriptions` or whisper.cpp's native `{root}/inference`. */
export type SttEndpointStyle = "openai" | "whispercpp";

export interface VoiceSettings {
  /** Speech-to-text server; voice input is offered once `baseUrl` is set. The API key lives in the secret store (`voice:stt`). */
  stt: {
    baseUrl: string;
    model: string;
    style: SttEndpointStyle;
    hasApiKey: boolean;
    /** ISO-639-1 code; "" = auto-detect. */
    language: string;
  };
  tts: {
    engine: "system" | "endpoint";
    /** Web Speech voice (`voiceURI`); unset = system default. */
    systemVoice?: string;
    /** Speaking rate (0.5–2; 1 = normal), both engines. */
    rate: number;
    /** OpenAI-compatible `/audio/speech` server (Kokoro-FastAPI, LocalAI, OpenAI). Key in the secret store (`voice:tts`). */
    baseUrl: string;
    model: string;
    voice: string;
    format: "mp3" | "wav" | "opus";
    hasApiKey: boolean;
  };
  /** Read each reply aloud when it finishes. */
  autoRead: boolean;
}

export interface KnowledgeSettings {
  /** Excerpts given to the model per turn (after reranking). */
  topK: number;
  /** Embedding model for new knowledge bases and chat attachments indexed instead of pasted. */
  defaultEmbed?: { providerId: string; modelId: string };
  /** llama.cpp reranker (`/v1/rerank`); unset = fused hybrid ranking only. */
  rerank?: { providerId: string; modelId: string };
}

// ---- engine-level types --------------------------------------------------

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/**
 * One provider call. Carries the fully resolved generation params flat on the request; `reasoning`
 * is the resolved think setting (undefined = don't mention thinking at all). Each adapter maps only
 * what its API understands.
 */
export interface ChatRequest extends Omit<GenParams, "think"> {
  model: string;
  messages: Message[];
  system?: string;
  tools?: ToolDefinition[];
  /**
   * "none": the model must answer without calling tools (the turn's final request after its tool budget).
   * `tools` stay in the request so the prompt (and its cache) is unchanged; adapters without a no-tools
   * switch leave the definitions out instead.
   */
  toolChoice?: "none";
  reasoning?: ThinkSetting;
  /**
   * Text the reply must start with (assistant prefill / "continue"). Adapters that support it send it
   * as a trailing assistant turn; the stream then carries only what comes after it. Only set when
   * `canContinue(cfg, modelId)` (providers/index.ts) is true.
   */
  prefill?: string;
  /** Ask for token log-probabilities (top 5 alternatives); only set for providers that support them. */
  logprobs?: boolean;
  /** llama.cpp: run on this server slot (`id_slot`; slot persistence). */
  idSlot?: number;
  stream: true;
}

/** Usage and timing figures a server reports (all optional; times in milliseconds). */
export interface UsageEvent {
  type: "usage";
  /** Full prompt size, including tokens reused from the cache. */
  tokensIn?: number;
  tokensOut?: number;
  /** Provider-measured generation time. */
  evalMs?: number;
  /** Provider-measured generation speed (llama.cpp predicted_per_second). */
  tokensPerSecond?: number;
  promptMs?: number;
  promptTokensPerSecond?: number;
  cachedTokens?: number;
  loadMs?: number;
  /** Server-side total time (Ollama total_duration). */
  totalMs?: number;
}

export type StreamEvent =
  /** `signature`: Gemini thought signature carried by this text (stored on the text part). */
  | { type: "text"; delta: string; signature?: string }
  | { type: "reasoning"; delta: string }
  /** `signature`: Gemini thought signature of the function call. */
  | { type: "tool_call"; id?: string; name?: string; argsDelta: string; index?: number; signature?: string }
  | UsageEvent
  /** Prompt-processing progress (llama.cpp `return_progress`). Transient; never persisted. */
  | { type: "progress"; processed: number; total: number; cached?: number }
  /** The server's id for this completion (llama.cpp: needed for the reasoning control endpoint). */
  | { type: "response_id"; id: string }
  /** Everything streamed as text so far in this response was reasoning (orphan `</think>`). */
  | { type: "retro_reasoning" }
  /** Log-probabilities of tokens just streamed as `text` (follows their text event). */
  | { type: "tokens"; tokens: TokenProb[] }
  /** Something the user should know about this reply (shown above it). */
  | { type: "notice"; message: string }
  | { type: "done"; finishReason: string }
  | { type: "error"; message: string; status?: number };

export interface ProviderAdapter {
  kind: ProviderKind;
  listModels(cfg: ProviderConfig, apiKey?: string): Promise<ModelInfo[]>;
  /** Identifies the server behind an OpenAI-compatible endpoint. Never throws. */
  detectFlavor?(cfg: ProviderConfig, apiKey?: string): Promise<ProviderFlavor>;
  chat(
    cfg: ProviderConfig,
    apiKey: string | undefined,
    req: ChatRequest,
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent>;
}
