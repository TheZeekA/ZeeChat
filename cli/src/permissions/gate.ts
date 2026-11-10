// The permission gate every edit, write, shell command, MCP call and outside-folder access
// goes through. Prompts are shown one at a time: a second ask waits for the first answer.

import path from "node:path";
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

  constructor(
    private readonly folder: string,
    private readonly store: PermissionStore,
    private readonly prompt: (req: PromptRequest) => Promise<PromptAnswer>,
  ) {}

  askEdit(file: string, diff: string): Promise<Decision> {
    return this.serial(async () => {
      const inside = this.isInside(file);
      if (inside && this.sessionEdits) return ALLOW;
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      if (inside) options.push({ value: "session", label: "Allow all edits this session" });
      options.push(DENY);
      const a = await this.ask({ kind: "edit", title: `Edit ${file}`, detail: diff, options });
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

  /** Asks, turning an answer that wasn't offered into a plain denial. */
  private async ask(req: PromptRequest): Promise<PromptAnswer> {
    const a = await this.prompt(req);
    if (!req.options.some((o) => o.value === a.option)) return { option: "deny" };
    return a;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private isInside(file: string): boolean {
    const rel = path.relative(path.resolve(this.folder), path.resolve(file));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
