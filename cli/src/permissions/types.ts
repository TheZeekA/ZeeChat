// The permission gate as the tools see it. Task 10's `Gate` implements this; tests use a fake.

import type { RuleLayer } from "./rules";

/** `text`, when set, is the whole tool result (a settings deny rule); `reason` is the user's. */
export type Decision = { kind: "allow" } | { kind: "deny"; reason?: string; text?: string };

export interface PermissionGate {
  /** An edit or write; `diff` is a unified diff (or the full content of a new file). */
  askEdit(path: string, diff: string, tool?: "edit" | "write"): Promise<Decision>;
  askShell(command: string): Promise<Decision>;
  /**
   * Any tool touching a path outside the project folder, reads included. `via`: the link it was
   * reached through (the path as given, already allowed), shown as `via → path`; rules match `path`.
   */
  askOutside(tool: string, path: string, via?: string): Promise<Decision>;
  askMcp(tool: string, args: unknown): Promise<Decision>;
  /** `fetch_url` (subject: the URL) or `web_search` (the query). Allowed unless a rule says otherwise. */
  askTool?(tool: string, subject: string): Promise<Decision>;
  /** A read-only tool on a path inside the folder: allowed unless a read deny/ask rule matches it. */
  askRead?(tool: string, path: string): Promise<Decision>;
  /**
   * True when a read deny or ask rule covers `path`: grep, glob and list leave it out of their
   * results (never prompting per file).
   */
  readHidden?(path: string): boolean;
  /** True when any read deny/ask rule exists (searches then say hidden files aren't searched). */
  hasReadLimits?(): boolean;
  /** Denies the open prompt and any queued asks (the turn was stopped). */
  cancelPending?(): void;
  /** Forgets this session's approvals (a fresh session started); saved shell rules stay. */
  resetSession?(): void;
  /** The active agent's permission rules (undefined: none); deny from any layer still wins. */
  setAgentLayer?(layer: RuleLayer | undefined): void;
  /** Whether a shell command would run without a prompt (allow rule or saved approval). Never prompts. */
  wouldAllowShell?(command: string): boolean;
}

/**
 * What the terminal UI is asked to show; Task 10's `Gate` builds these. `restore`/`skip`/`cancel`
 * are the undo prompt's (a file changed by hand since the agent's edit).
 */
export type PromptChoice = "once" | "session" | "always" | "deny" | "restore" | "skip" | "cancel";

export interface PromptOption {
  value: PromptChoice;
  label: string;
}

export interface PromptRequest {
  kind: "edit" | "shell" | "outside" | "mcp" | "tool" | "undo";
  title: string;
  /** The diff, the full command, the path, or the MCP arguments (undo: the diff it would make). */
  detail: string;
  /** The file an edit or undo prompt is about (its extension picks the colours for the code). */
  path?: string;
  options: PromptOption[];
}

export interface PromptAnswer {
  option: PromptChoice;
  /** Optional free text when denying ("deny and tell it why"). */
  reason?: string;
}

/** The tool result sent to the model when the user declines. */
export function denialText(d: { reason?: string; text?: string }): string {
  if (d.text) return d.text;
  const reason = d.reason?.trim();
  return reason ? `The user declined this action. Reason: ${reason}` : "The user declined this action.";
}

/** The tool result for an action a settings-file deny rule refuses. */
export function ruleDeniedText(rule: string, file: string): string {
  return `This action is not allowed by the user's settings (rule "${rule}" in ${file}).`;
}
