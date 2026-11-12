// One terminal agent session: the conversation with the model in a project folder. `send` runs a
// turn through the engine's runTurn with the agent options, and every change is written to
// `<data dir>\cli\sessions\<folder hash>\<id>.json`. Nothing goes to the desktop's database.
//
// The permission gate is passed in ready to use: whoever builds it (main.tsx) must call
// `PermissionStore.load()` first, since Gate does not.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import { estimateMessageTokens, estimateSystemTokens, estimateTokens, estimateToolTokens, withSummary } from "../../../src/engine/context";
import { contextLimitFor, requestParams } from "../../../src/engine/params";
import { isLlamaServerProvider } from "../../../src/engine/flavor";
import { getAdapter, isLocalProvider } from "../../../src/engine/providers";
import { endReasoning } from "../../../src/engine/providers/openai";
import { runTurn, type LiveState, type RunnerDeps } from "../../../src/engine/runner";
import { summarizeMessages } from "../../../src/engine/summarize";
import { cleanTitle, fallbackTitle, generateTitle } from "../../../src/engine/title";
import { BUILTIN_KEYS, enabledTools } from "../../../src/engine/tools/registry";
import type { Tool } from "../../../src/engine/tools/types";
import type { ContextSummary, Conversation, Message, Part, ProviderAdapter, ProviderConfig, ProviderKind } from "../../../src/engine/types";
import { builtinAgents, primaryAgents, type AgentDef } from "../agents/registry";
import { isReadOnlyCommand, PLAN_SHELL_REFUSAL } from "../agents/readOnly";
import type { LoadedConfig } from "../config/load";
import { agentConvParams, modelName, resolveModelName, smallContextWarning } from "../config/model";
import { writeFileAtomic, type ModelRef } from "../config/state";
import type { HostClient } from "../host/client";
import { folderKey } from "../permissions/store";
import { resolveMentions, type ResolvedMentions } from "../mentions/resolve";
import { maskSecrets } from "../settings/mask";
import { exportSession } from "../sessions/export";
import { SESSION_SCHEMA_VERSION, type StoredSession } from "../sessions/store";
import { Snapshots, type TurnRecord } from "../snapshots/recorder";
import { applyChanges, shown, type FileChange, type UndoAsk, type UndoResult } from "../snapshots/undo";
import type { RuleLayer } from "../permissions/rules";
import { denialText, type Decision, type PermissionGate } from "../permissions/types";
import type { ZSettings } from "../settings/schema";
import { outputCaps, type OutputCaps } from "../tools/common";
import { createFileTools } from "../tools/files";
import { loadSkillsSync, skillsPromptSection, type LoadedSkills, type SkillSourceOptions } from "../skills/load";
import { createSkillTool } from "../skills/tool";
import { createShellTool, type ShellInfo } from "../tools/shell";
import { bufferTokens, DEFAULT_KEEP_TOKENS, splitForCompaction } from "./compact";
import { buildAgentSystemPrompt, type AgentEnv } from "./systemPrompt";

export interface SessionUi {
  onAssistant(m: Message): void;
  onToolMessage(m: Message): void;
  onLive?(l: LiveState): void;
  onNotice(text: string): void;
  /** Called once with the session's title (already masked) when it has been generated. */
  onTitle?(title: string): void;
}

export interface SendOptions {
  /** The model for this one turn (a custom command's `model`); the session's model is unchanged. */
  model?: ModelRef;
  /** Added to the user message after its text (`@file` mentions resolved with `attach`). */
  attachments?: Part[];
  /** The agent for this one turn (a custom command's `agent`); the session's agent is unchanged. */
  agent?: string;
}

export interface AgentSessionOptions {
  folder: string;
  config: LoadedConfig;
  host: HostClient;
  gate: PermissionGate;
  /** The detected shell (`detectShell(settings.shell.program)`); family default "powershell". */
  shell: ShellInfo & { name: string };
  /**
   * The effective settings file settings (trust applied): `shell.timeout`/`shell.env` reach the
   * shell tool and `tool_output` sets the output caps. Absent: round 1's defaults.
   */
  settings?: ZSettings;
  model: ModelRef;
  /** Model for the title (settings `small_model`); the turn's model when unset or unavailable. */
  smallModel?: ModelRef;
  /** A stored session to carry on: keeps its id (and so its file), messages, title, summary and agent. */
  resume?: StoredSession;
  dataDir: string;
  /** Tests: a stand-in for the engine's generateTitle. */
  titleFn?: typeof generateTitle;
  /** Tests: a stand-in for the engine's runTurn. */
  runTurn?: (deps: RunnerDeps) => Promise<Message>;
  /** Tests: adapters by provider kind (default: the engine's). */
  adapterFor?: (kind: ProviderKind) => ProviderAdapter;
  /** Tests: fixed environment for the system prompt. */
  env?: Partial<AgentEnv>;
  now?: () => number;
  /** Longest wait in dispose() for the turn and the session file (default 5000 ms). */
  disposeTimeoutMs?: number;
  /**
   * Values masked in error text and notices before they reach the screen or the session file (the
   * settings files' `secretValues`). Every provider's API key and header values are added here.
   */
  secrets?: Iterable<string>;
  /** Project instructions loaded by the caller (`loadInstructions`); added to the system prompt. */
  instructions?: { text: string; files: string[]; warnings?: string[] };
  /** Where skills are read from; absent: no skills. The list is taken when the session starts. */
  skills?: SkillSourceOptions;
  /** Every agent (`loadAgents`); default: the built-ins, build and plan. */
  agents?: AgentDef[];
  /** The agent to start in; default: a resumed session's, else settings `default_agent`, else build. */
  agent?: string;
}

/** Agent-turn options for the runner (see the design: long turns, ended by the user with Esc). */
export const AGENT_RUN_OPTIONS = {
  maxToolRounds: 200,
  maxToolRepairs: 5,
  maxStalledRounds: 0,
  serialToolCalls: true,
  pruneToolResults: true,
  retryEmptyReply: true,
} as const satisfies Partial<RunnerDeps>;

/** What a tool gets when its permission prompt was closed because the user stopped the turn. */
const STOPPED: Decision = { kind: "deny", reason: "The user stopped the turn." };

const BUDGET_NOTICE = "Thinking passed the model's reasoning budget; press Esc to stop it.";

/**
 * The messages as a request should carry them: a reply that ended in context_overflow holds only the
 * "context is full" text (and whatever partial text came before it), which would mislead the model if
 * sent back. Its text is replaced by a short note, and any tool calls it made stay so each still pairs
 * with its result. The reply is never dropped whole: two user messages in a row are refused by some
 * chat templates (llama-server's Gemma and Mistral ones). The session's own list, the transcript and
 * the saved file keep it as it was.
 */
export const OVERFLOW_NOTE = "(This reply was cut off: the context window was full.)";

function withoutOverflow(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || m.meta?.finishReason !== "context_overflow") return m;
    const calls = m.parts.filter((p) => p.type === "tool_call");
    return { ...m, parts: [{ type: "text", text: OVERFLOW_NOTE }, ...calls] };
  });
}

/**
 * The tools plan keeps (spec "Agents": read-only tools, fetch/search, and a shell limited to the
 * read-only list). An allow list, so a tool added later (or any MCP tool) is left out until it is
 * known to change nothing.
 */
const PLAN_TOOLS = new Set(["skill", "read", "list", "glob", "grep", "shell", "fetch_url", "web_search", "get_current_datetime", "calculator"]);

/** The read-only language-server tools plan keeps, by name (none exist yet; never by prefix). */
const PLAN_LSP_TOOLS: ReadonlySet<string> = new Set<string>();

/**
 * The session whose agent rules a gate holds. The gate outlives sessions (/new builds a new one on
 * it), so a turn of an older session that ends late must not put its agent's rules back.
 */
const gateOwner = new WeakMap<PermissionGate, AgentSession>();

const GLOB_KEY = /[*?[\]{}()!+@]/;

/**
 * An agent's `tools` switch for one tool: its own name's entry, else the last matching glob
 * (`"mcp__*": false`), else on. Names match in any case, like the globs: `"Edit": false` must not
 * leave edit on.
 */
function toolOn(map: Record<string, boolean>, name: string): boolean {
  const lower = name.toLowerCase();
  let exact: boolean | undefined;
  for (const [key, v] of Object.entries(map)) if (key.toLowerCase() === lower) exact = v;
  if (exact !== undefined) return exact;
  let on = true;
  for (const [key, v] of Object.entries(map)) {
    if (GLOB_KEY.test(key) && picomatch.isMatch(name, key, { nocase: true, dot: true })) on = v;
  }
  return on;
}

/** An agent's permission rules as a gate layer (none when it has no `permissions`). */
function agentLayer(agent: AgentDef): RuleLayer | undefined {
  if (!agent.permissions) return undefined;
  const where = agent.source === "builtin" ? "built in" : agent.source;
  return { source: `agent "${agent.name}" (${where})`, trusted: agent.trusted, rules: agent.permissions };
}

/** The engine's web tools and the argument the permission rules match: the URL, the query. */
const WEB_SUBJECT: Record<string, string> = { fetch_url: "url", web_search: "query" };

export const SUMMARY_NOTICE = "Earlier messages were summarised to make room in the context window.";

/** Folder of this project's session files: sha1 of the lower-case folder, first 12 hex digits. */
export function sessionDir(dataDir: string, folder: string): string {
  const hash = createHash("sha1").update(folderKey(folder)).digest("hex").slice(0, 12);
  return path.join(dataDir, "cli", "sessions", hash);
}

/** Whether `folder` or a parent holds a `.git` (folder or worktree file). */
function inGitRepo(folder: string): boolean {
  for (let dir = path.resolve(folder); ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/** One undo `/redo` can take back; `files`: the absolute paths the undo restored. */
interface RedoEntry {
  turn: TurnRecord;
  files: string[];
  messages: Message[];
  summary?: ContextSummary;
  compacted?: ContextSummary;
}

function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class AgentSession {
  readonly id: string;
  messages: Message[] = [];
  /** Output limits from settings `tool_output` (the tools use them; `@file` mentions will too). */
  readonly caps: OutputCaps;
  /** The instruction files in the system prompt (the welcome view lists them). */
  readonly instructionFiles: string[];
  /** Warnings from loading them (shown after /new; the first session's go in the start notices). */
  readonly instructionWarnings: string[];
  /**
   * The skills at session start (the prompt lists them, so it stays stable; changes apply from /new)
   * and where they came from, so a child session can inherit both.
   */
  readonly skillList: LoadedSkills;
  /** Kept for future sub-agents: a child session is built from the same source. */
  readonly skillSource: SkillSourceOptions | undefined;

  private readonly opts: AgentSessionOptions;
  private readonly env: AgentEnv;
  /** System prompts by agent name: each built the first time that agent runs, then reused unchanged. */
  private readonly prompts = new Map<string, string>();
  private agents: AgentDef[];
  /** A turn is running: switching agents mid-turn moves the gate's agent rules when it ends. */
  private inTurn = false;
  /** The running turn's agent (a one-turn agent, or the active one). */
  private turnAgent: string | undefined;
  /** Notices for the next turn (an unknown starting agent). */
  private pending: string[] = [];
  private readonly baseTools: Tool[];
  private readonly file: string;
  private readonly now: () => number;
  private readonly createdAt: number;
  private model: ModelRef;
  private summary: ContextSummary | undefined;
  /** Filled by later features (title after the first reply, the active agent, /compact); saved when set. */
  private _title: string | undefined;
  /** The active agent's name (saved with the session). */
  private agentName: string;
  private compacted: ContextSummary | undefined;
  /** The title request in flight (dispose waits for it) and its abort. */
  private titling: Promise<void> | undefined;
  private titleAbort: AbortController | undefined;
  private abort: AbortController | undefined;
  private running: Promise<unknown> = Promise.resolve();
  private writing: Promise<unknown> = Promise.resolve();
  /** Models already warned about (no tools, small window): once per model per session. */
  private warned = new Set<string>();
  private saveFailed = false;
  /** Counts stop() calls: a send queued before a stop never runs. */
  private stops = 0;
  /** The gate the tools use: every ask also ends as a denial when the turn is stopped. */
  private readonly gate: PermissionGate;
  /** Masked in errors and notices (never in what is sent to the provider). */
  private readonly secrets: Set<string>;
  /** Undo snapshots of the files the agent changes (none when settings `snapshots` is false). */
  readonly snapshots: Snapshots | undefined;
  /** Where the one "snapshots failed" notice goes; held until a turn gives a place for it. */
  private snapUi: SessionUi | undefined;
  private snapNotice: string | undefined;
  private pruned = false;
  /**
   * What `/redo` can put back, newest last: the undone turn, the files the undo restored, the
   * messages it removed and the summaries it dropped. In memory only (a resumed session starts
   * with none); a new send clears it.
   */
  private redoStack: RedoEntry[] = [];

  constructor(opts: AgentSessionOptions) {
    this.opts = opts;
    this.secrets = new Set(opts.secrets ?? []);
    for (const p of opts.config.providers) {
      if (p.apiKey) this.secrets.add(p.apiKey);
      for (const v of Object.values(p.cfg.headers ?? {})) if (v) this.secrets.add(v);
    }
    this.now = opts.now ?? Date.now;
    const resume = opts.resume;
    this.id = resume?.id ?? randomUUID();
    this.createdAt = resume?.createdAt ?? this.now();
    if (resume) {
      this.messages = [...resume.messages];
      this._title = resume.title;
      this.summary = resume.summary;
      this.compacted = resume.compacted;
    }
    this.model = { ...opts.model };
    this.env = {
      folder: opts.folder,
      shellName: opts.shell.name,
      isGitRepo: opts.env?.isGitRepo ?? inGitRepo(opts.folder),
      date: localDate(new Date(this.createdAt)),
      os: `Windows ${os.release()}`,
      ...opts.env,
    };
    this.agents = opts.agents ?? builtinAgents();
    const wanted = opts.agent ?? resume?.agent ?? opts.settings?.default_agent ?? "build";
    const start = this.findAgent(wanted);
    if (!start) this.pending.push(`No agent named "${wanted}"; using build.`);
    this.agentName = start?.name ?? "build";
    this.instructionFiles = [...(opts.instructions?.files ?? [])];
    this.instructionWarnings = [...(opts.instructions?.warnings ?? [])];
    this.skillSource = opts.skills;
    this.skillList = opts.skills ? loadSkillsSync(opts.skills) : { skills: [], notOffered: [], warnings: [] };
    // A fresh session (at start and on /new) starts without the last one's session approvals.
    opts.gate.resetSession?.();
    gateOwner.set(opts.gate, this);
    this.setGateAgent(this.agent);
    this.gate = this.stoppable(opts.gate);
    this.caps = outputCaps(opts.settings?.tool_output);
    const shellSettings = opts.settings?.shell;
    if (opts.settings?.snapshots !== false) {
      this.snapshots = new Snapshots({
        dataDir: opts.dataDir,
        folder: opts.folder,
        sessionId: this.id,
        mask: (t) => this.mask(t),
        onError: (e) => {
          this.snapNotice = this.mask(`Undo history could not be saved for this session (${e instanceof Error ? e.message : String(e)}). Edits still work.`);
          this.flushSnapNotice();
        },
      });
    }
    this.baseTools = [
      ...createFileTools({ root: opts.folder, host: opts.host, permissions: this.gate, caps: this.caps, ...(this.snapshots ? { recorder: this.snapshots } : {}) }),
      createShellTool({
        root: opts.folder,
        shell: { exe: opts.shell.exe, name: opts.shell.name, ...(opts.shell.family ? { family: opts.shell.family } : {}) },
        permissions: this.gate,
        maxOutputChars: this.caps.shellChars,
        ...(this.snapshots ? { recorder: this.snapshots } : {}),
        ...(shellSettings?.timeout !== undefined ? { defaultTimeoutMs: shellSettings.timeout } : {}),
        ...(shellSettings?.env ? { env: shellSettings.env } : {}),
      }),
      // Only when a skill is on at start: no tool (and no prompt section) otherwise.
      ...(opts.skills && this.skillList.skills.some((s) => s.enabled) ? [createSkillTool(opts.skills, this.caps)] : []),
    ];
    this.file = path.join(sessionDir(opts.dataDir, opts.folder), `${this.id}.json`);
  }

  /** The session's title (undefined until generated after the first reply). */
  get title(): string | undefined {
    return this._title;
  }

  get currentModel(): ModelRef {
    return { ...this.model };
  }

  setModel(m: ModelRef): void {
    this.model = { ...m };
  }

  /** The active agent. */
  get agent(): AgentDef {
    return this.findAgent(this.agentName) ?? this.agents.find((a) => a.name === "build") ?? builtinAgents()[0];
  }

  /**
   * Switches the active agent from the next turn on (its prompt, tools, model and rules). Returns
   * the error text for a name that isn't a primary agent, changing nothing.
   */
  setAgent(name: string): string | undefined {
    const a = this.findAgent(name);
    if (!a) return `No agent named "${name.trim()}". Agents: ${primaryAgents(this.agents).map((x) => x.name).join(", ")}.`;
    if (a.mode === "subagent") return `"${a.name}" is a sub-agent; it can only be used through the task tool.`;
    this.agentName = a.name;
    // During a turn its own agent's rules stay until it ends (turn() then applies these).
    if (!this.inTurn) this.setGateAgent(a);
    return undefined;
  }

  /**
   * Takes on the agents a `/config reload` loaded, now: the active agent (and a running turn's) is
   * looked up again by name, so its rules are the reloaded ones (a trusted project switched to safe
   * settings loses its agents' allow rules at once, not at /new). An active agent that went away
   * gives way to build. Returns the notices to show.
   */
  updateAgents(defs: AgentDef[]): string[] {
    const notices: string[] = [];
    const before = new Map(this.agents.map((a) => [a.name, a]));
    this.agents = defs;
    // A prompt that changed is rebuilt; unchanged ones stay byte-stable for prompt caching.
    for (const name of [...this.prompts.keys()]) {
      const now = this.findAgent(name);
      if (!now || now.prompt !== before.get(name)?.prompt) this.prompts.delete(name);
    }
    if (!this.findAgent(this.agentName)) {
      notices.push(`The agent "${this.agentName}" is no longer defined; using build.`);
      this.agentName = "build";
    }
    const running = this.inTurn && this.turnAgent !== undefined ? this.findAgent(this.turnAgent) : undefined;
    this.setGateAgent(running ?? this.agent);
    return notices;
  }

  /** Puts `agent`'s rules on the gate, unless a newer session has taken the gate over. */
  private setGateAgent(agent: AgentDef): void {
    if (gateOwner.get(this.opts.gate) !== this) return;
    this.opts.gate.setAgentLayer?.(agentLayer(agent));
  }

  private findAgent(name: string): AgentDef | undefined {
    const n = name.trim().toLowerCase();
    return this.agents.find((a) => a.name === n);
  }

  /** The agent's system prompt: built once per agent, so it stays byte-stable for prompt caching. */
  private promptFor(agent: AgentDef): string {
    let p = this.prompts.get(agent.name);
    if (p === undefined) {
      p = buildAgentSystemPrompt(this.env, this.opts.instructions?.text, agent.prompt, skillsPromptSection(this.skillList.skills));
      this.prompts.set(agent.name, p);
    }
    return p;
  }

  /**
   * Runs one user turn. Resolves when the turn has ended (answered, stopped or failed).
   * `opts.model` is used for this turn only (a custom command's `model`).
   */
  async send(text: string, ui: SessionUi, opts: SendOptions = {}): Promise<void> {
    // A new turn makes the undone ones a different history: they can no longer be redone.
    this.redoStack = [];
    const stops = this.stops;
    const turn = this.running.then(() => (stops === this.stops ? this.turn(text, this.maskedUi(ui), opts) : undefined));
    this.running = turn.catch(() => {});
    try {
      await turn;
    } catch (e) {
      throw new Error(this.mask(e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * Resolves `@file` mentions for a turn on `model` (default: the session's): its `vision` decides
   * whether images attach, `tool_output` caps the text, and the session's gate asks for paths
   * outside the folder and applies the read rules (Esc denies an open prompt, as in a turn).
   */
  async attach(paths: string[], model: ModelRef = this.model): Promise<ResolvedMentions> {
    const info = this.opts.config.providers.find((p) => p.cfg.id === model.providerId)?.cfg.models.find((m) => m.id === model.modelId);
    await this.running;
    // stop() aborts this like a turn: the open prompt is denied and no further mention is asked about.
    const abort = new AbortController();
    this.abort = abort;
    try {
      const r = await resolveMentions(paths, {
        root: this.opts.folder,
        host: this.opts.host,
        gate: this.gate,
        vision: info?.vision === true,
        toolOutput: { max_lines: this.caps.maxLines, max_bytes: this.caps.maxBytes },
        signal: abort.signal,
      });
      return { ...r, notices: r.notices.map((n) => this.mask(n)) };
    } finally {
      if (this.abort === abort) this.abort = undefined;
    }
  }

  /**
   * Runs `command` with the session's shell tool, asking the gate first exactly like the agent's
   * own calls, and returns the tool's result: the output, or the denial text (a custom command's
   * `` !`command` ``). stop() ends it, and its prompt, like a turn.
   */
  async runShell(command: string, opts: { timeoutMs?: number } = {}): Promise<string> {
    const shell = this.baseTools.find((t) => t.definition.name === "shell");
    if (!shell) return "Error: the shell tool isn't available";
    await this.running;
    const abort = new AbortController();
    this.abort = abort;
    try {
      return await shell.run({ command, ...(opts.timeoutMs !== undefined ? { timeout_ms: opts.timeoutMs } : {}) }, { settings: this.opts.config.settings, signal: abort.signal });
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (this.abort === abort) this.abort = undefined;
    }
  }

  /** `/export`: the session as Markdown in the project folder, asked like an edit. Returns the notice text. */
  async exportMarkdown(): Promise<string> {
    await this.running;
    return exportSession({
      folder: this.opts.folder,
      gate: this.gate,
      id: this.id,
      title: this._title,
      createdAt: this.createdAt,
      providerId: this.model.providerId,
      modelId: this.model.modelId,
      messages: this.messages,
      mask: (t) => this.mask(t),
    });
  }

  /**
   * `/undo`: puts back the files of the most recent turn that changed any, and removes that turn
   * and every later one (they changed no files) from the conversation. A file changed by hand
   * since is asked about with `ask` (kind "undo") before anything is written; Cancel changes
   * nothing. Repeated calls walk further back.
   */
  async undo(ask: UndoAsk): Promise<UndoResult> {
    const snaps = this.snapshots;
    if (!snaps) return { kind: "off" };
    await this.running;
    const turns = snaps.turns();
    // The newest turn with file changes that is still in the conversation (undone ones are not).
    let turn: TurnRecord | undefined;
    let cut = -1;
    for (const t of turns) {
      if (!t.files.length) continue;
      const i = this.messages.findIndex((m) => m.id === t.turnId && m.role === "user");
      if (i > cut) {
        cut = i;
        turn = t;
      }
    }
    if (!turn) return { kind: "nothing" };
    const target = turn;
    const removed = this.messages.slice(cut);
    const ids = new Set(removed.map((m) => m.id));
    const commands = turns.filter((t) => ids.has(t.turnId)).flatMap((t) => t.commands);
    const changes: FileChange[] = target.files.map((f) => ({
      path: f.path,
      want: () => this.blob(target.turnId, f.original === "absent" ? undefined : f.original),
      // "" : the file was gone when the turn ended.
      expect: f.afterHash || undefined,
    }));
    const r = await applyChanges({ folder: this.opts.folder, changes, ask, mode: "undo", commands });
    if (r.cancelled) return { kind: "cancelled" };

    this.messages = this.messages.slice(0, cut);
    const entry: RedoEntry = { turn: target, files: r.restored, messages: removed };
    // A summary of messages that are gone no longer describes the conversation (ruling P3).
    if (this.summary && ids.has(this.summary.throughId)) {
      entry.summary = this.summary;
      this.summary = undefined;
    }
    if (this.compacted && ids.has(this.compacted.throughId)) {
      entry.compacted = this.compacted;
      this.compacted = undefined;
    }
    this.redoStack.push(entry);
    const saveError = await this.saveQuietly();
    const first = removed[0].parts[0];
    return {
      kind: "done",
      ...this.shownResult(r),
      commands,
      ...(first?.type === "text" ? { userText: first.text } : {}),
      ...(saveError ? { saveError } : {}),
    };
  }

  /**
   * `/redo`: puts the agent's versions of the files the last undo restored back, and the messages
   * it removed. A file changed since the undo is asked about first, as in undo.
   */
  async redo(ask: UndoAsk): Promise<UndoResult> {
    if (!this.snapshots) return { kind: "off" };
    await this.running;
    const entry = this.redoStack[this.redoStack.length - 1];
    if (!entry) return { kind: "nothing" };
    const files = entry.turn.files.filter((f) => entry.files.includes(f.path));
    // The agent's version is known when it was saved (`after`) or when the file was read back as
    // gone (`afterMissing`). Otherwise recording failed: deleting or guessing would destroy work,
    // so the file is left as it is and reported.
    const unknown = files.filter((f) => !f.after && !f.afterMissing);
    const changes: FileChange[] = files
      .filter((f) => !unknown.includes(f))
      .map((f) => ({
        path: f.path,
        want: () => this.blob(entry.turn.turnId, f.after),
        expect: f.original === "absent" ? undefined : f.originalHash,
      }));
    const r = await applyChanges({ folder: this.opts.folder, changes, ask, mode: "redo", commands: [] });
    if (r.cancelled) return { kind: "cancelled" };
    r.failed.push(...unknown.map((f) => ({ path: f.path, reason: "the agent's version of it wasn't saved, so it was left as it is" })));
    this.redoStack.pop();
    this.messages = [...this.messages, ...entry.messages];
    if (entry.summary) this.summary = entry.summary;
    if (entry.compacted) this.compacted = entry.compacted;
    const saveError = await this.saveQuietly();
    return { kind: "done", ...this.shownResult(r), commands: [], ...(saveError ? { saveError } : {}) };
  }

  /** A snapshot blob's bytes; undefined for no blob (the file should not exist). */
  private async blob(turnId: string, name: string | undefined): Promise<Uint8Array | undefined> {
    if (!name) return undefined;
    const p = this.snapshots?.blobPath(turnId, name);
    if (!p) throw new Error(`unexpected snapshot name ${name}`);
    return fs.promises.readFile(p);
  }

  private shownResult(r: { restored: string[]; skipped: string[]; failed: { path: string; reason: string }[] }) {
    const name = (p: string) => this.mask(shown(this.opts.folder, p));
    return {
      restored: r.restored.map(name),
      skipped: r.skipped.map(name),
      ...(r.failed.length ? { failed: r.failed.map((f) => ({ path: name(f.path), reason: this.mask(f.reason) })) } : {}),
    };
  }

  /**
   * Saves after undo/redo. Never throws (the files are already back); a failure comes back as the
   * masked reason, for the screen to tell: the stored session would otherwise still hold the turn.
   */
  private async saveQuietly(): Promise<string | undefined> {
    try {
      await this.save();
      return undefined;
    } catch (e) {
      return this.mask(e instanceof Error ? e.message : String(e));
    }
  }

  private flushSnapNotice(): void {
    if (!this.snapNotice || !this.snapUi) return;
    const n = this.snapNotice;
    this.snapNotice = undefined;
    this.snapUi.onNotice(n);
  }

  private mask(text: string): string {
    return maskSecrets(text, this.secrets);
  }

  /** More values to mask from now on (`/git`: credentials found in a remote URL). */
  addSecrets(values: Iterable<string>): void {
    for (const v of values) if (v) this.secrets.add(v);
  }

  /**
   * A copy of the message (and its meta) with the error and notices masked; parts are shared and
   * untouched. Always a copy: the runner fills in the error on its own object after handing it out.
   */
  private masked(m: Message): Message {
    const meta = m.meta;
    if (!meta) return { ...m };
    return {
      ...m,
      meta: {
        ...meta,
        ...(meta.error !== undefined ? { error: this.mask(meta.error) } : {}),
        ...(meta.notices ? { notices: meta.notices.map((n) => this.mask(n)) } : {}),
      },
    };
  }

  private maskedUi(ui: SessionUi): SessionUi {
    return {
      onAssistant: (m) => ui.onAssistant(this.masked(m)),
      onToolMessage: (m) => ui.onToolMessage(this.masked(m)),
      ...(ui.onLive ? { onLive: ui.onLive } : {}),
      onNotice: (t) => ui.onNotice(this.mask(t)),
      ...(ui.onTitle ? { onTitle: (t: string) => ui.onTitle!(this.mask(t)) } : {}),
    };
  }

  /**
   * Stops the running turn (Esc): the model request, any running tool and any open permission
   * prompt (answered as a denial). Sends still waiting behind it are dropped.
   */
  stop(): void {
    this.stops++;
    this.abort?.abort();
    this.opts.gate.cancelPending?.();
  }

  /**
   * Stops any turn and waits for it and for the session file to be written, at most
   * `disposeTimeoutMs` (default 5 s) so exit never hangs on a turn that ignores the stop.
   */
  async dispose(): Promise<void> {
    this.stop();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((r) => {
      timer = setTimeout(r, this.opts.disposeTimeoutMs ?? 5000);
      timer.unref?.();
    });
    try {
      await Promise.race([this.running.then(() => this.titling).then(() => this.writing).then(() => this.snapshots?.flush()), limit]);
    } finally {
      clearTimeout(timer);
      // A title request that outlived the wait must not write after exit.
      this.titleAbort?.abort();
    }
  }

  /**
   * After the first reply: asks the small model (else the turn's) for a title in the background,
   * so send() never waits for it. Falls back to the first user line. Masked before it is kept.
   */
  private startTitle(ui: SessionUi, model: ModelRef, conv: Conversation): void {
    if (this._title || this.titling || !this.messages.some((m) => m.role === "assistant")) return;
    const { config } = this.opts;
    const entry =
      (this.opts.smallModel && config.providers.find((p) => p.cfg.id === this.opts.smallModel!.providerId && p.cfg.models.some((x) => x.id === this.opts.smallModel!.modelId))) ||
      config.providers.find((p) => p.cfg.id === model.providerId);
    const modelId = entry && entry.cfg.id === this.opts.smallModel?.providerId ? this.opts.smallModel.modelId : model.modelId;
    if (!entry) return;
    const first = this.messages.find((m) => m.role === "user");
    const text = first?.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim() ?? "";
    const abort = new AbortController();
    this.titleAbort = abort;
    const { cfg, apiKey } = entry;
    const run = async (): Promise<void> => {
      let title = "";
      try {
        const { numCtx, keepAlive, reasoning } = requestParams(cfg, modelId, config.settings, conv);
        const adapter = (this.opts.adapterFor ?? getAdapter)(cfg.kind);
        title = cleanTitle(await (this.opts.titleFn ?? generateTitle)(adapter, cfg, apiKey, modelId, text, abort.signal, { numCtx, keepAlive, reasoning }));
      } catch {
        title = "";
      }
      if (!title) title = fallbackTitle(text);
      title = this.mask(title);
      if (this._title || abort.signal.aborted) return;
      this._title = title;
      ui.onTitle?.(title);
      await this.trySave(ui);
    };
    this.titling = run().finally(() => {
      if (this.titleAbort === abort) this.titleAbort = undefined;
    });
  }

  /** `agent`: a turn's agent, whose `temperature` the request uses (summaries and titles have none). */
  private convFor(cfg: ProviderConfig, modelId: string, agent?: AgentDef): Conversation {
    const { config } = this.opts;
    return {
      id: this.id,
      title: "",
      createdAt: this.createdAt,
      updatedAt: this.now(),
      providerId: cfg.id,
      modelId,
      pinned: false,
      archived: false,
      // `compaction.auto: false` leaves overflow to plain truncation (no summaries at all).
      params: {
        ...agentConvParams(cfg, modelId, config.settings),
        overflow: this.opts.settings?.compaction?.auto === false ? "truncate" : "summarize",
        ...(this.summary ? { contextSummary: this.summary } : {}),
        ...(agent?.temperature !== undefined ? { temperature: agent.temperature } : {}),
      },
    };
  }

  /** What a request carries: the messages after the compaction, and the agent's system prompt with its summary. */
  private sent(agent: AgentDef = this.agent): { messages: Message[]; system: string } {
    const system = this.promptFor(agent);
    const c = this.compacted;
    const at = c ? this.messages.findIndex((m) => m.id === c.throughId) : -1;
    if (!c || at < 0) return { messages: withoutOverflow(this.messages), system };
    return { messages: withoutOverflow(this.messages.slice(at + 1)), system: withSummary(system, c.text) };
  }

  /**
   * `/compact`: summarises the older turns now (everything but the last `keep_tokens` of recent
   * turns), with `small_model` when set. Returns the notice text; throws when the summary fails.
   * Runs like a turn: later sends wait for it and Esc stops it.
   */
  async compact(reason: "manual" | "auto" = "manual"): Promise<string> {
    const stops = this.stops;
    const job = this.running.then(async (): Promise<string> => {
      if (stops !== this.stops) return "Compaction stopped.";
      const abort = new AbortController();
      this.abort = abort;
      try {
        const n = await this.compactNow(this.model, abort.signal);
        if (n === 0) return reason === "auto" ? "" : "Nothing to compact yet.";
        const err = await this.saveQuietly();
        return `Compacted ${n} earlier message${n === 1 ? "" : "s"} into a summary.${err ? ` Couldn't save the session: ${err}` : ""}`;
      } catch (e) {
        if (abort.signal.aborted) return "Compaction stopped.";
        throw new Error(this.mask(e instanceof Error ? e.message : String(e)));
      } finally {
        if (this.abort === abort) this.abort = undefined;
      }
    });
    this.running = job.catch(() => {});
    return job;
  }

  /** Before a turn: compacts when the request would pass the window minus `compaction.buffer`. Never blocks the turn. */
  private async autoCompact(ui: SessionUi, model: ModelRef, conv: Conversation, text: string, signal: AbortSignal, agent: AgentDef): Promise<void> {
    if (this.opts.settings?.compaction?.auto === false || signal.aborted) return;
    const entry = this.opts.config.providers.find((p) => p.cfg.id === model.providerId);
    if (!entry) return;
    const limit = contextLimitFor(entry.cfg, model.modelId, this.opts.config.settings, conv);
    if (!limit) return;
    const sent = this.sent(agent);
    const estimate =
      estimateSystemTokens(sent.system) +
      estimateToolTokens(this.tools(agent).map((t) => t.definition)) +
      sent.messages.reduce((n, m) => n + estimateMessageTokens(m), 0) +
      estimateTokens(text);
    if (estimate <= limit - bufferTokens(this.opts.settings?.compaction?.buffer, limit)) return;
    try {
      const n = await this.compactNow(model, signal);
      if (n > 0) {
        ui.onNotice(`Compacted ${n} earlier message${n === 1 ? "" : "s"} into a summary.`);
        await this.trySave(ui);
      }
    } catch (e) {
      if (signal.aborted) return;
      ui.onNotice(this.mask(`Couldn't summarise the earlier messages (${e instanceof Error ? e.message : String(e)}); carrying on without.`));
    }
  }

  /**
   * Summarises the older part of what is sent into `this.compacted` (the earlier summary and the
   * engine's own overflow summary are folded in). Returns how many messages it covered; 0 when
   * nothing is older than `keep_tokens`. Throws on a failed or empty summary, changing nothing.
   */
  private async compactNow(model: ModelRef, signal: AbortSignal): Promise<number> {
    const { config } = this.opts;
    const keep = this.opts.settings?.compaction?.keep_tokens ?? DEFAULT_KEEP_TOKENS;
    const { older } = splitForCompaction(this.sent().messages, keep);
    if (!older.length) return 0;

    // The small model when it is available, else the turn's.
    const small = this.opts.smallModel;
    const entry =
      (small && config.providers.find((p) => p.cfg.id === small.providerId && p.cfg.models.some((x) => x.id === small.modelId))) ||
      config.providers.find((p) => p.cfg.id === model.providerId);
    if (!entry) throw new Error(`The model ${model.modelId} is no longer available.`);
    const modelId = small && entry.cfg.id === small.providerId && entry.cfg.models.some((x) => x.id === small.modelId) ? small.modelId : model.modelId;

    // What the older messages are summarised on top of: the earlier compaction and, when it covers
    // part of them, the engine's overflow summary (its covered messages are not sent again).
    let toSummarise = older;
    const previous: string[] = [];
    if (this.compacted) previous.push(this.compacted.text);
    const s = this.summary;
    const j = s ? older.findIndex((m) => m.id === s.throughId) : -1;
    if (s && j >= 0) {
      previous.push(s.text);
      toSummarise = older.slice(j + 1);
    }
    const prev = previous.length ? previous.join("\n\n") : undefined;

    let text = prev ?? "";
    if (toSummarise.length) {
      const conv = this.convFor(entry.cfg, modelId);
      const { numCtx, keepAlive, reasoning } = requestParams(entry.cfg, modelId, config.settings, conv);
      const adapter = (this.opts.adapterFor ?? getAdapter)(entry.cfg.kind);
      text = await summarizeMessages(
        { adapter, cfg: entry.cfg, apiKey: entry.apiKey, modelId, params: { numCtx, keepAlive, reasoning } },
        toSummarise,
        prev,
        signal,
        2048,
      );
    }
    if (signal.aborted) throw new Error("Compaction stopped.");
    // Built from messages that were masked already, but model output: masked again before it is kept.
    this.compacted = { text: this.mask(text), throughId: older[older.length - 1].id, createdAt: this.now() };
    this.summary = undefined;
    return older.length;
  }

  private async turn(text: string, ui: SessionUi, opts: SendOptions): Promise<void> {
    // Set before anything else, so a stop during the steps below is not lost.
    const abort = new AbortController();
    this.abort = abort;
    for (const n of this.pending.splice(0)) ui.onNotice(n);
    let agent = this.agent;
    if (opts.agent !== undefined) {
      const one = this.findAgent(opts.agent);
      if (one) agent = one;
      else ui.onNotice(`No agent named "${opts.agent.trim()}"; using ${agent.name}.`);
    }
    // The turn's agent rules hold for the whole turn; the active agent's come back after it.
    this.inTurn = true;
    this.turnAgent = agent.name;
    this.setGateAgent(agent);
    try {
      await this.runOne(text, ui, abort, opts.model ?? this.agentModel(agent, ui) ?? this.model, opts.attachments ?? [], agent);
    } finally {
      this.inTurn = false;
      this.turnAgent = undefined;
      this.setGateAgent(this.agent);
      if (this.abort === abort) this.abort = undefined;
    }
  }

  /** The agent's own `model`, when it names one that is available; otherwise a notice (once per agent). */
  private agentModel(agent: AgentDef, ui: SessionUi): ModelRef | undefined {
    if (!agent.model) return undefined;
    const found = resolveModelName(this.opts.config, agent.model);
    if (found) return found;
    const key = `agent:${agent.name}`;
    if (!this.warned.has(key)) {
      this.warned.add(key);
      ui.onNotice(`The ${agent.name} agent's model "${agent.model}" isn't available; using ${modelName(this.opts.config, this.model)}.`);
    }
    return undefined;
  }

  private async runOne(text: string, ui: SessionUi, abort: AbortController, model: ModelRef, attachments: Part[], agent: AgentDef): Promise<void> {
    const { config } = this.opts;
    const entry = config.providers.find((p) => p.cfg.id === model.providerId);
    const info = entry?.cfg.models.find((m) => m.id === model.modelId);
    if (!entry || !info) {
      ui.onNotice(`The model ${model.modelId} is no longer available. Pick another model with /model.`);
      return;
    }
    const { cfg, apiKey } = entry;
    const key = `${cfg.id}/${info.id}`;

    const conv = this.convFor(cfg, info.id, agent);

    if (!this.warned.has(key)) {
      this.warned.add(key);
      if (info.tools === false) {
        ui.onNotice(`${info.label || info.id} can't use tools, so it can chat but not read or change files. Pick another model with /model.`);
      }
      const small = smallContextWarning(contextLimitFor(cfg, info.id, config.settings, conv), isLocalProvider(cfg));
      if (small) ui.onNotice(small);
    }

    await this.autoCompact(ui, model, conv, text, abort.signal, agent);

    // Stopped before the message went anywhere: drop it.
    if (abort.signal.aborted) return;
    const user: Message = {
      id: randomUUID(),
      conversationId: this.id,
      role: "user",
      createdAt: this.now(),
      parts: [{ type: "text", text }, ...attachments],
      ...(this.messages.length ? { parentId: this.messages[this.messages.length - 1].id } : {}),
    };
    this.messages.push(user);
    await this.trySave(ui);

    if (this.snapshots) {
      this.snapUi = ui;
      this.snapshots.beginTurn(user.id);
      this.flushSnapNotice();
      // Once per session, before the first change: older sessions' undo history makes room.
      if (!this.pruned) {
        this.pruned = true;
        if ((await this.snapshots.prune(this.id)) > 0) ui.onNotice("Snapshot storage over 500 MB: removed undo history of older sessions.");
        this.flushSnapNotice();
      }
    }

    const adapter = (this.opts.adapterFor ?? getAdapter)(cfg.kind);
    // After a compaction only the messages since it go out, with its summary in the system prompt.
    const sent = this.sent(agent);
    let completionId: string | undefined;
    let budgetNoticed = false;
    const deps: RunnerDeps = {
      adapter,
      cfg,
      apiKey,
      settings: config.settings,
      conv,
      messages: sent.messages,
      tools: this.tools(agent),
      systemPrompt: sent.system,
      ...AGENT_RUN_OPTIONS,
      ...(agent.maxSteps !== undefined ? { maxToolRounds: agent.maxSteps } : {}),
      // What is kept and saved has its error text masked; the runner's own copy (and so what goes
      // to the provider) is never changed.
      onAssistant: (m) => {
        this.upsert(this.masked(m));
        ui.onAssistant(m);
      },
      onToolMessage: (m) => {
        this.upsert(this.masked(m));
        ui.onToolMessage(m);
      },
      onLive: (l) => {
        completionId = l.completionId; // undefined once the request ends, so a stale id is never used
        ui.onLive?.(l);
      },
      // Thinking passed the model's budget. llama-server can be told to stop thinking in place
      // ("Answer now"); elsewhere there is nothing to do but say so. At most one notice per turn.
      onReasoningBudget: () => {
        const once = (text: string) => {
          if (budgetNoticed) return;
          budgetNoticed = true;
          ui.onNotice(this.mask(text));
        };
        if (!isLlamaServerProvider(cfg) || !completionId) return once(BUDGET_NOTICE);
        const id = completionId;
        endReasoning(cfg, apiKey, id, info.id).then(
          (r) => {
            if (r !== "ok") once(BUDGET_NOTICE);
          },
          (e) => once(`Couldn't end the thinking (${e instanceof Error ? e.message : String(e)}); press Esc to stop it.`),
        );
      },
      persist: async (m) => {
        this.upsert(this.masked(m));
        await this.trySave(ui);
      },
      // Earlier turns that no longer fit are summarised by the same model, with its own window.
      summarize: (msgs, previous, signal, maxTokens) => {
        const { numCtx, keepAlive, reasoning } = requestParams(cfg, info.id, config.settings, conv);
        return summarizeMessages({ adapter, cfg, apiKey, modelId: info.id, params: { numCtx, keepAlive, reasoning } }, msgs, previous, signal, maxTokens);
      },
      onSummary: async (summary) => {
        // Saved with the session (and sent back), like every other text that reaches the file: masked.
        this.summary = { ...summary, text: this.mask(summary.text) };
        ui.onNotice(SUMMARY_NOTICE);
      },
      signal: abort.signal,
      now: this.now,
    };
    try {
      await (this.opts.runTurn ?? runTurn)(deps);
    } finally {
      await this.trySave(ui);
    }
    this.startTitle(ui, model, conv);
  }

  /**
   * `gate` with every ask also settled as a denial once the running turn is stopped, so a tool
   * waiting on an unanswered prompt returns and the runner ends the turn as aborted.
   */
  private stoppable(gate: PermissionGate): PermissionGate {
    const race = (ask: () => Promise<Decision>): Promise<Decision> => {
      const signal = this.abort?.signal;
      if (!signal) return ask();
      if (signal.aborted) return Promise.resolve(STOPPED);
      return new Promise<Decision>((resolve, reject) => {
        const onAbort = () => resolve(STOPPED);
        signal.addEventListener("abort", onAbort, { once: true });
        ask()
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", onAbort));
      });
    };
    return {
      askEdit: (file, diff, tool) => race(() => gate.askEdit(file, diff, tool)),
      askShell: (command) => race(() => gate.askShell(command)),
      askOutside: (tool, file, via) => race(() => (via === undefined ? gate.askOutside(tool, file) : gate.askOutside(tool, file, via))),
      askMcp: (tool, args) => race(() => gate.askMcp(tool, args)),
      ...(gate.askTool ? { askTool: (tool: string, subject: string) => race(() => gate.askTool!(tool, subject)) } : {}),
      ...(gate.askRead ? { askRead: (tool: string, file: string) => race(() => gate.askRead!(tool, file)) } : {}),
      ...(gate.readHidden ? { readHidden: (file: string) => gate.readHidden!(file) } : {}),
      ...(gate.hasReadLimits ? { hasReadLimits: () => gate.hasReadLimits!() } : {}),
      cancelPending: () => gate.cancelPending?.(),
    };
  }

  /**
   * File tools, shell, the built-ins enabled in desktop settings (`fetch_url`/`web_search` checked
   * against the settings rules first), and the running MCP servers' tools (asking first), shaped by
   * the agent: a read-only agent (plan) keeps only PLAN_TOOLS with its shell limited, and the
   * agent's `tools` switches tools off (never on: a switch can't give plan back `edit`).
   */
  private tools(agent: AgentDef = this.agent): Tool[] {
    // The Workspace file tools need the desktop app (the host serves no workspace_* commands); the
    // terminal has its own file tools.
    const desktop = enabledTools(this.opts.config.settings).filter((t) => t.mcpServerId || BUILTIN_KEYS[t.definition.name] !== "workspace");
    const extra = desktop.map((t) =>
      t.mcpServerId ? this.askFirst(t) : WEB_SUBJECT[t.definition.name] ? this.checkFirst(t, WEB_SUBJECT[t.definition.name]) : t,
    );
    let all = [...this.baseTools, ...extra];
    if (agent.readOnly) {
      all = all
        .filter((t) => !t.mcpServerId && (PLAN_TOOLS.has(t.definition.name) || PLAN_LSP_TOOLS.has(t.definition.name)))
        .map((t) => (t.definition.name === "shell" ? this.readOnlyShell(t) : t));
    }
    const map = agent.tools;
    return map ? all.filter((t) => toolOn(map, t.definition.name)) : all;
  }

  /**
   * Plan's shell: runs a command only when every part is on the read-only list and a settings allow
   * rule or a saved approval already allows it, so it never prompts and never changes anything.
   */
  private readOnlyShell(shell: Tool): Tool {
    const gate = this.opts.gate;
    return {
      ...shell,
      async run(args, ctx) {
        const v = (args as Record<string, unknown>).command;
        const command = typeof v === "string" ? v : "";
        if (!isReadOnlyCommand(command) || gate.wouldAllowShell?.(command) !== true) return PLAN_SHELL_REFUSAL;
        return shell.run(args, ctx);
      },
    };
  }

  /** A web tool that asks the gate (with its URL or query) before it runs. */
  private checkFirst(tool: Tool, subjectArg: string): Tool {
    const gate = this.gate;
    return {
      ...tool,
      async run(args, ctx) {
        if (gate.askTool) {
          const v = (args as Record<string, unknown>)[subjectArg];
          const d = await gate.askTool(tool.definition.name, typeof v === "string" ? v.trim() : "");
          if (d.kind === "deny") return denialText(d);
        }
        return tool.run(args, ctx);
      },
    };
  }

  private askFirst(tool: Tool): Tool {
    const gate = this.gate;
    return {
      ...tool,
      async run(args, ctx) {
        const d = await gate.askMcp(tool.definition.name, args);
        if (d.kind === "deny") return denialText(d);
        return tool.run(args, ctx);
      },
    };
  }

  private upsert(m: Message): void {
    const i = this.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) this.messages[i] = m;
    else this.messages.push(m);
  }

  /** Saves; a failure is told once (the session goes on, it just isn't kept). */
  private async trySave(ui: SessionUi): Promise<void> {
    try {
      await this.save();
    } catch (e) {
      if (this.saveFailed) return;
      this.saveFailed = true;
      ui.onNotice(`Couldn't save this session to ${this.file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Writes the whole session (atomically); writes are queued so the newest state lands last. */
  private save(): Promise<void> {
    const run = this.writing.then(() => {
      // Tokens are summed from the assistant replies' reported usage.
      let input = 0;
      let output = 0;
      for (const m of this.messages) {
        if (m.role !== "assistant") continue;
        input += m.meta?.tokensIn ?? 0;
        output += m.meta?.tokensOut ?? 0;
      }
      const data = {
        schemaVersion: SESSION_SCHEMA_VERSION,
        id: this.id,
        folder: this.opts.folder,
        createdAt: this.createdAt,
        updatedAt: this.now(),
        providerId: this.model.providerId,
        modelId: this.model.modelId,
        agent: this.agentName,
        ...(this._title ? { title: this._title } : {}),
        ...(this.summary ? { summary: this.summary } : {}),
        ...(this.compacted ? { compacted: this.compacted } : {}),
        tokens: { input, output },
        messages: this.messages,
      };
      return writeFileAtomic(this.file, JSON.stringify(data) + "\n");
    });
    this.writing = run.catch(() => {});
    return run;
  }
}
