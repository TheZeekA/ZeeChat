// The permission gate every edit, write, shell command, MCP call and outside-folder access
// goes through. Prompts are shown one at a time: a second ask waits for the first answer.

import fs from "node:fs";
import path from "node:path";
import { isInside } from "../tools/paths";
import { isAllowed, isBlanketRule, splitCommand, suggestRule } from "./match";
import type { PermissionStore } from "./store";
import type { Decision, PermissionGate, PromptAnswer, PromptOption, PromptRequest } from "./types";

const ALLOW: Decision = { kind: "allow" };

export class Gate implements PermissionGate {
  private queue: Promise<unknown> = Promise.resolve();
  /** "Allow all edits this session". Not persisted; never covers files outside the folder. */
  private sessionEdits = false;
  /** MCP tools allowed for this session. */
  private sessionMcp = new Set<string>();
  /** Aborted by cancelPending(): every ask made before then is denied, shown or still queued. */
  private cancel = new AbortController();

  /**
   * `prompt` gets an AbortSignal that fires when the prompt is cancelled (the turn was stopped): the
   * UI should close it then; its answer is ignored.
   */
  constructor(
    private readonly folder: string,
    private readonly store: PermissionStore,
    private readonly prompt: (req: PromptRequest, signal?: AbortSignal) => Promise<PromptAnswer>,
  ) {}

  /** Denies the open prompt (its signal fires) and every queued ask; later asks prompt as usual. */
  cancelPending(): void {
    this.cancel.abort();
    this.cancel = new AbortController();
  }

  /**
   * Forgets "Allow all edits this session" and the MCP tools allowed this session: a fresh session
   * (/new) starts with none. Saved shell rules are kept.
   */
  resetSession(): void {
    this.sessionEdits = false;
    this.sessionMcp.clear();
  }

  askEdit(file: string, diff: string): Promise<Decision> {
    return this.serial(async () => {
      const root = this.rootOf(file);
      const inside = root !== undefined;
      if (inside && this.sessionEdits) return ALLOW;
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      if (inside) options.push({ value: "session", label: "Allow all edits this session" });
      options.push(DENY);
      // Inside the folder the title names the file as the transcript does (relative); outside, in full.
      const shown = inside ? path.relative(root, path.resolve(file)) : file;
      const a = await this.ask({ kind: "edit", title: `Edit ${shown}`, detail: diff, options });
      if (a.option === "session") this.sessionEdits = true;
      return decide(a);
    });
  }

  askShell(command: string): Promise<Decision> {
    return this.serial(async () => {
      if (isAllowed(command, this.store.rules(this.folder))) return ALLOW;
      const parts = splitCommand(command);
      const rules = parts ? [...new Set(parts.map(suggestRule).filter(Boolean))] : [];
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      // No "always" when a part's rule would allow a whole runtime (`node`, `git`).
      if (rules.length > 0 && !rules.some(isBlanketRule)) {
        options.push({ value: "always", label: `Always allow ${rules.map((r) => `\`${r}\``).join(", ")} in this folder` });
      }
      options.push(DENY);
      const a = await this.ask({ kind: "shell", title: "Run a shell command", detail: command, options });
      if (a.option === "always") {
        try {
          await this.store.addRules(this.folder, rules);
        } catch {
          // The rule stays in memory for this session; the command itself was approved.
        }
      }
      return decide(a);
    });
  }

  askOutside(tool: string, file: string): Promise<Decision> {
    return this.serial(async () => {
      const a = await this.ask({
        kind: "outside",
        title: `${tool}: a path outside the project folder`,
        detail: file,
        options: [{ value: "once", label: "Allow once" }, DENY],
      });
      return decide(a);
    });
  }

  askMcp(tool: string, args: unknown): Promise<Decision> {
    return this.serial(async () => {
      if (this.sessionMcp.has(tool)) return ALLOW;
      const a = await this.ask({
        kind: "mcp",
        title: `Use the MCP tool ${tool}`,
        detail: showArgs(args),
        options: [{ value: "once", label: "Allow once" }, { value: "session", label: `Allow ${tool} this session` }, DENY],
      });
      if (a.option === "session") this.sessionMcp.add(tool);
      return decide(a);
    });
  }

  /** The signal of the ask being run by `serial` (set while it runs). */
  private current: AbortSignal | undefined;

  /** Asks, turning an answer that wasn't offered (or a cancelled prompt) into a plain denial. */
  private async ask(req: PromptRequest): Promise<PromptAnswer> {
    const signal = this.current ?? this.cancel.signal;
    if (signal.aborted) return { option: "deny" };
    const a = await new Promise<PromptAnswer>((resolve, reject) => {
      const onAbort = () => resolve({ option: "deny" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.prompt(req, signal).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
    if (signal.aborted) return { option: "deny" };
    if (!req.options.some((o) => o.value === a.option)) return { option: "deny" };
    return a;
  }

  /** Runs asks one at a time; an ask cancelled while it waited is denied without prompting. */
  private serial(fn: () => Promise<Decision>): Promise<Decision> {
    const signal = this.cancel.signal;
    const run = this.queue.then(async () => {
      if (signal.aborted) return { kind: "deny" } as Decision;
      this.current = signal;
      try {
        return await fn();
      } finally {
        this.current = undefined;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** The folder's real path (junctions, subst and mapped drives resolved), as the tools' paths are. */
  private realFolder: string | undefined;

  /** The root `file` is inside: the folder as given or its real path. */
  private rootOf(file: string): string | undefined {
    const given = path.resolve(this.folder);
    if (isInside(given, file)) return given;
    if (this.realFolder === undefined) {
      try {
        this.realFolder = fs.realpathSync.native(given);
      } catch {
        this.realFolder = given;
      }
    }
    return isInside(this.realFolder, file) ? this.realFolder : undefined;
  }
}

const DENY: PromptOption = { value: "deny", label: "Deny" };

function decide(a: PromptAnswer): Decision {
  if (a.option !== "deny") return ALLOW;
  const reason = a.reason?.trim();
  return reason ? { kind: "deny", reason } : { kind: "deny" };
}

function showArgs(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? String(args);
  } catch {
    return String(args);
  }
}
