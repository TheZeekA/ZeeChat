// The permission gate every edit, write, shell command, MCP call, web tool and outside-folder access
// goes through. Prompts are shown one at a time: a second ask waits for the first answer.
//
// Settings-file rules come first (spec "Permissions" → "Order of sources"): a deny rule from any
// file refuses without asking; an ask rule prompts even when a saved rule or a session approval
// would allow; then an allow rule (trusted files only), a saved rule or a session approval allows;
// otherwise round 1's behaviour applies. In a trusted folder every edit and shell prompt also offers
// "Always allow" (edits inside the folder, or the exact command text when no first-words rule can
// cover it safely), and auto-approve answers allow for every prompt no deny or ask rule decides,
// except paths outside the folder (and, while shell deny or ask rules exist, commands those rules
// can't be checked against reliably). Exact approvals hold for one shell family. Plan's read-only shell check (`wouldAllowShell`) never counts
// exact approvals or auto-approve.

import fs from "node:fs";
import path from "node:path";
import { isInside } from "../tools/paths";
import { alwaysRules, commandName, exactCommand, isAllowed, isBlanketRule, splitCommand, suggestRule, words } from "./match";
import { evaluate, isRefusedAllow, ruleEntries, type Effect, type RuleEntry, type RuleHit, type RuleLayer, type RuleTool } from "./rules";
import { EXACT_FAMILIES, type PermissionStore } from "./store";
import { ruleDeniedText, type Decision, type PermissionGate, type PromptAnswer, type PromptOption, type PromptRequest } from "./types";

const ALLOW: Decision = { kind: "allow" };

/** The shell the commands run in. Only PowerShell commands can be allowed without asking. */
export type ShellFamily = "powershell" | "cmd" | "other";

/**
 * The family of a shell program, by its file name exactly: `pwsh`, `powershell` or `cmd` (with or
 * without `.exe`). Anything else (`notpwsh.exe`, `powershell-wrapper.exe`) is "other", so it gets
 * no PowerShell allow rules.
 */
export function shellFamilyOf(program: string): ShellFamily {
  const base = path.win32.basename(program.trim()).toLowerCase().replace(/\.exe$/, "");
  if (base === "pwsh" || base === "powershell") return "powershell";
  if (base === "cmd") return "cmd";
  return "other";
}

/** Where a rule saved with "Always allow" is shown as coming from. */
export const SAVED_SOURCE = "saved in permissions.json";

/** One active rule, as `/permissions` lists it. */
export interface ListedRule {
  tool: string;
  pattern: string;
  effect: Effect;
  /** The settings file, or SAVED_SOURCE. */
  source: string;
  /** Saved in permissions.json (removable from `/permissions`). */
  saved: boolean;
  /** An exact-command approval: the shell family it holds for. */
  family?: ShellFamily;
}

export interface GateOptions {
  /** The settings files' permission rules, lowest first (see trust: each knows whether it's trusted). */
  layers?: RuleLayer[];
  /** Default "powershell". */
  shellFamily?: ShellFamily;
  /**
   * The folder "Always allow" approvals are saved for: the project (its settings file's folder, else
   * its git root), so starting in a subfolder uses the same approvals. Approvals saved earlier for
   * the start folder itself still count. Default: the start folder.
   */
  projectFolder?: string;
  /**
   * The folder is trusted: it has a trust record and the user didn't choose safe settings for it.
   * Only then are "Always allow edits", exact-command approvals and auto-approve offered and
   * honoured. Default false.
   */
  trusted?: boolean;
}

const WEB_TOOLS: Record<string, string> = { fetch_url: "Fetch a web page", web_search: "Search the web" };

const slashPath = (p: string) => p.split(path.sep).join("/");

function ruleDeny(hit: RuleHit): Decision {
  return { kind: "deny", text: ruleDeniedText(hit.rule ?? "", hit.source ?? "") };
}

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
  private layers: RuleLayer[];
  private readonly powershell: boolean;
  /** The shell the commands run in: exact approvals hold only for the family they were given in. */
  private readonly family: ShellFamily;

  constructor(
    private readonly folder: string,
    private readonly store: PermissionStore,
    private readonly prompt: (req: PromptRequest, signal?: AbortSignal) => Promise<PromptAnswer>,
    opts: GateOptions = {},
  ) {
    this.layers = opts.layers ?? [];
    this.family = opts.shellFamily ?? "powershell";
    this.powershell = this.family === "powershell";
    this.saveFolder = opts.projectFolder ?? folder;
    this.trusted = opts.trusted ?? false;
  }

  private trusted: boolean;

  /** Whether the folder is trusted (see GateOptions.trusted). */
  get isTrustedFolder(): boolean {
    return this.trusted;
  }

  /** The folder's trust changed (`/config reload` can switch to safe settings): applies from the next check. */
  setTrusted(trusted: boolean): void {
    this.trusted = trusted;
  }

  /** Auto-approve is on: saved for the project, and the folder is trusted. */
  get autoApprove(): boolean {
    return this.trusted && this.savedFolders.some((f) => this.store.auto(f));
  }

  /**
   * `/auto on|off`, saved for the project. Turning it on needs a trusted folder; off clears it for
   * every folder whose approvals apply (the start folder's older save too).
   */
  async setAutoApprove(on: boolean): Promise<void> {
    if (on) {
      if (!this.trusted) throw new Error(AUTO_NEEDS_TRUST);
      await this.store.setAuto(this.saveFolder, true);
      return;
    }
    for (const f of this.savedFolders) await this.store.setAuto(f, false);
  }

  /** "Always allow edits in this project" was chosen (and the folder is trusted). */
  private savedEdits(): boolean {
    return this.trusted && this.savedFolders.some((f) => this.store.edits(f));
  }

  /** An exact-command approval given in this shell family covers `command` (the folder is trusted). */
  private savedExact(command: string): boolean {
    if (!this.trusted) return false;
    const text = exactCommand(command);
    return text !== "" && this.savedFolders.some((f) => this.store.exactRules(f, this.family).includes(text));
  }

  /** The settings' and the agent's shell deny and ask rules. */
  private shellLimits(): RuleEntry[] {
    return this.allLayers.flatMap((l) => ruleEntries(l).filter((e) => e.tool === "shell" && e.effect !== "allow"));
  }

  /**
   * Deny and ask rules match a command's leading text, so another spelling gets past them: a
   * wrapped form (`& {git push}`, `(git push)`, `iex 'git push'`) or a program named with its path
   * or `.exe` (`C:\git\bin\git.exe push`). True when the command looks like one: a part, with its
   * program's path and extension removed, matches a deny or ask rule; or the command doesn't split
   * cleanly (or the shell isn't PowerShell) and contains a deny or ask rule's literal text before
   * its first `*`. Such a command is treated as an ask rule would be: it prompts, Allow once or Deny.
   */
  private masksRule(command: string, parts: string[] | null): boolean {
    // Each part (or, when it can't be split, each rough piece) in every form the program may see.
    const pieces = parts ?? command.split(/[;&|\r\n]+/);
    const respelled = pieces.some((p) =>
      ruleForms(p).some((f) => {
        const e = this.check("shell", f).effect;
        return e === "deny" || e === "ask";
      }),
    );
    if (respelled || (parts && this.powershell)) return respelled;
    const text = command.replace(/\s+/g, " ").toLowerCase();
    return this.shellLimits().some((e) => {
      const lead = (e.bare ? "" : e.pattern.split("*")[0]).replace(/\s+/g, " ").trim().toLowerCase();
      // As whole words only (the rule `rm *` is not in `-Confirm` or `Format-Table`), with every
      // separator a command can sit between counting as a boundary.
      return lead !== "" && new RegExp(`(?:^|[\\s{(;|&'",=])${escapeRegExp(lead)}(?=$|[\\s'"})\\];|&,])`).test(text);
    });
  }

  /**
   * Whether auto-approve may allow a command (its deny and ask rules already checked). Not when it
   * doesn't split cleanly or the shell isn't PowerShell while any shell deny or ask rule exists, in
   * the settings or the agent's: the rules can't be checked reliably there, so it asks as before.
   */
  private autoAllowsShell(parts: string[] | null): boolean {
    if (!this.autoApprove) return false;
    return (parts !== null && this.powershell) || this.shellLimits().length === 0;
  }

  private readonly saveFolder: string;
  /** The folders whose saved approvals apply: the project's, and the start folder's (older saves). */
  private get savedFolders(): string[] {
    return path.resolve(this.saveFolder).toLowerCase() === path.resolve(this.folder).toLowerCase() ? [this.saveFolder] : [this.saveFolder, this.folder];
  }
  private savedShell(): string[] {
    return [...new Set(this.savedFolders.flatMap((f) => this.store.rules(f)))];
  }
  private savedMcp(): string[] {
    return [...new Set(this.savedFolders.flatMap((f) => this.store.mcpRules(f)))];
  }

  /** The active agent's `permissions` (spec "Agents"), evaluated with the settings layers. */
  private agentLayer: RuleLayer | undefined;

  /** The settings layers and the agent's: deny anywhere wins, allow only from a trusted layer. */
  private get allLayers(): RuleLayer[] {
    return this.agentLayer ? [...this.layers, this.agentLayer] : this.layers;
  }

  private check(tool: RuleTool, subject: string): RuleHit {
    return evaluate(tool, subject, this.allLayers, this.powershell);
  }

  /** The settings files' rules changed (`/config reload`): they apply from the next check on. */
  setLayers(layers: RuleLayer[]): void {
    this.layers = layers;
  }

  /**
   * The active agent's rules (undefined: none). They merge with the settings rules: a deny from
   * either side still wins, and an untrusted agent's allow rules never count.
   */
  setAgentLayer(layer: RuleLayer | undefined): void {
    this.agentLayer = layer;
  }

  /**
   * Whether `command` would run without a prompt: PowerShell only, no deny or ask rule matches,
   * and every part is allowed by a settings (or agent) allow rule or a saved approval. Session
   * approvals don't exist for shell commands. Never prompts; false when the command can't be split.
   */
  wouldAllowShell(command: string): boolean {
    if (!this.powershell) return false;
    const hit = this.check("shell", command);
    if (hit.effect === "deny" || hit.effect === "ask") return false;
    const parts = splitCommand(command);
    if (!parts || parts.length === 0) return false;
    if (this.masksRule(command, parts)) return false;
    if (hit.effect === "allow") return true;
    const saved = this.savedShell();
    return parts.every((p) => isAllowed(p, saved) || this.check("shell", p).effect === "allow");
  }

  /** Every active rule: the settings files' and the agent's (allow rules only from trusted ones), then the saved ones. */
  listRules(): ListedRule[] {
    const out: ListedRule[] = [];
    for (const layer of this.allLayers) {
      for (const e of ruleEntries(layer)) {
        if (e.effect === "allow" && (!layer.trusted || isRefusedAllow(e))) continue;
        out.push({ tool: e.tool, pattern: e.pattern, effect: e.effect, source: layer.source, saved: false });
      }
    }
    // Listed even while the folder isn't trusted (they apply again once it is), so they can be removed.
    const saved = (tool: string, pattern: string, family?: ShellFamily) =>
      out.push({ tool, pattern, effect: "allow", source: SAVED_SOURCE, saved: true, ...(family ? { family } : {}) });
    if (this.savedFolders.some((f) => this.store.auto(f))) saved("auto", AUTO_PATTERN);
    if (this.savedFolders.some((f) => this.store.edits(f))) saved("edits", EDITS_PATTERN);
    // Every family's, named: an approval given in cmd shows as `exact (cmd)`.
    for (const fam of EXACT_FAMILIES) {
      for (const r of new Set(this.savedFolders.flatMap((f) => this.store.exactRules(f, fam)))) saved(`exact (${fam})`, r, fam);
    }
    for (const r of this.savedShell()) saved("shell", r);
    for (const r of this.savedMcp()) saved("mcp", r);
    return out;
  }

  /** Removes a rule saved in permissions.json; a settings-file rule is left alone (edit the file). */
  async removeStoredRule(rule: ListedRule): Promise<void> {
    if (!rule.saved) return;
    for (const f of this.savedFolders) {
      if (rule.tool === "auto") await this.store.setAuto(f, false);
      else if (rule.tool === "edits") await this.store.setEdits(f, false);
      else if (rule.family) await this.store.removeExact(f, rule.family, rule.pattern);
      else await this.store.removeRule(f, rule.tool === "mcp" ? "mcp" : "shell", rule.pattern);
    }
  }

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

  askEdit(file: string, diff: string, tool: "edit" | "write" = "edit"): Promise<Decision> {
    return this.serial(async () => {
      const root = this.rootOf(file);
      const inside = root !== undefined;
      const hit = this.check(tool, inside ? slashPath(path.relative(root, path.resolve(file))) : slashPath(path.resolve(file)));
      if (hit.effect === "deny") return ruleDeny(hit);
      const forced = hit.effect === "ask";
      // An ask rule beats every approval and auto-approve (once or deny only). Session and saved
      // approvals and auto-approve never cover a file outside the folder.
      if (!forced && (hit.effect === "allow" || (inside && (this.sessionEdits || this.savedEdits() || this.autoApprove)))) return ALLOW;
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      if (inside && !forced) {
        options.push({ value: "session", label: "Allow all edits this session" });
        if (this.trusted) options.push({ value: "always", label: "Always allow edits in this project" });
      }
      options.push(DENY);
      // Inside the folder the title names the file as the transcript does (relative); outside, in full.
      const shown = inside ? path.relative(root, path.resolve(file)) : file;
      const a = await this.ask({ kind: "edit", title: `Edit ${shown}`, detail: diff, path: file, options });
      if (a.option === "session") this.sessionEdits = true;
      if (a.option === "always") {
        try {
          await this.store.setEdits(this.saveFolder, true);
        } catch {
          // Kept in memory for this run; the edit itself was approved.
        }
      }
      return decide(a);
    });
  }

  askShell(command: string): Promise<Decision> {
    return this.serial(async () => {
      const hit = this.check("shell", command);
      if (hit.effect === "deny") return ruleDeny(hit);
      const parts = splitCommand(command);
      // An ask rule, or a command that looks like a rule's command spelled another way: once or deny.
      const forced = hit.effect === "ask" || this.masksRule(command, parts);
      // Only PowerShell commands are auto-allowed: the splitter understands PowerShell alone. Each
      // part may be covered by a settings rule or a saved one.
      if (!forced && this.powershell) {
        if (hit.effect === "allow") return ALLOW;
        const saved = this.savedShell();
        if (parts && parts.length > 0 && parts.every((p) => isAllowed(p, saved) || this.check("shell", p).effect === "allow")) return ALLOW;
      }
      // In a trusted folder: an exact-command approval (given in this shell family), then
      // auto-approve. Never past an ask rule.
      if (!forced && (this.savedExact(command) || this.autoAllowsShell(parts))) return ALLOW;
      const rules = parts ? [...new Set(parts.map(suggestRule).filter(Boolean))] : [];
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      // First-words rules: PowerShell only, and none that would allow a whole runtime (`node`,
      // `git`). A trusted folder offers the exact text whenever no safe rule can cover the command.
      // (Untrusted, the offer is as before: a part with a code option can still be offered a rule that
      // never matches it.)
      let offered: string[] | undefined;
      if (this.powershell) offered = this.trusted ? alwaysRules(command) : rules.length > 0 && !rules.some(isBlanketRule) ? rules : undefined;
      if (!forced && offered) {
        options.push({ value: "always", label: `Always allow ${offered.map((r) => `\`${r}\``).join(", ")} in this project` });
      } else if (!forced && this.trusted) {
        options.push({ value: "always", label: "Always allow this exact command in this project" });
      }
      options.push(DENY);
      const a = await this.ask({ kind: "shell", title: "Run a shell command", detail: command, options });
      if (a.option === "always") {
        try {
          if (offered) await this.store.addRules(this.saveFolder, offered);
          else await this.store.addExact(this.saveFolder, this.family, exactCommand(command));
        } catch {
          // The rule stays in memory for this session; the command itself was approved.
        }
      }
      return decide(a);
    });
  }

  askOutside(tool: string, file: string, via?: string): Promise<Decision> {
    return this.serial(async () => {
      // Allowed only by an edit/write/read rule naming that outside path (an absolute pattern).
      const hit = this.check(tool === "edit" || tool === "write" ? tool : "read", slashPath(path.resolve(file)));
      if (hit.effect === "deny") return ruleDeny(hit);
      if (hit.effect === "allow") return ALLOW;
      const a = await this.ask({
        kind: "outside",
        title: `${tool}: a path outside the project folder`,
        detail: via ? `${via} → ${file}` : file,
        options: [{ value: "once", label: "Allow once" }, DENY],
      });
      return decide(a);
    });
  }

  askMcp(tool: string, args: unknown): Promise<Decision> {
    return this.serial(async () => {
      const hit = this.check("mcp", tool);
      if (hit.effect === "deny") return ruleDeny(hit);
      const forced = hit.effect === "ask";
      if (!forced && (hit.effect === "allow" || this.sessionMcp.has(tool) || this.savedMcp().includes(tool) || this.autoApprove)) return ALLOW;
      const options: PromptOption[] = [{ value: "once", label: "Allow once" }];
      if (!forced) {
        options.push({ value: "session", label: `Allow ${tool} this session` }, { value: "always", label: "Always allow this tool in this project" });
      }
      options.push(DENY);
      const a = await this.ask({ kind: "mcp", title: `Use the MCP tool ${tool}`, detail: showArgs(args), options });
      if (a.option === "session") this.sessionMcp.add(tool);
      if (a.option === "always") {
        try {
          await this.store.addMcpRule(this.saveFolder, tool);
        } catch {
          // The rule stays in memory for this session; the call itself was approved.
        }
      }
      return decide(a);
    });
  }

  /** `fetch_url` / `web_search`: allowed (as in round 1) unless a settings rule denies or asks. */
  askTool(tool: string, subject: string): Promise<Decision> {
    const title = WEB_TOOLS[tool];
    if (!title) return Promise.resolve(ALLOW);
    return this.byRule(tool as RuleTool, subject, { kind: "tool", title, detail: subject });
  }

  /** A read-only tool on a path inside the folder: allowed unless a read deny or ask rule matches. */
  askRead(tool: string, file: string): Promise<Decision> {
    const root = this.rootOf(file);
    // Outside the folder askOutside decides.
    if (root === undefined) return Promise.resolve(ALLOW);
    const rel = slashPath(path.relative(root, path.resolve(file))) || ".";
    return this.byRule("read", rel, { kind: "tool", title: `${tool}: ${rel}`, detail: rel });
  }

  /** True when a read deny or ask rule covers `file` (searches and listings leave it out). */
  readHidden(file: string): boolean {
    const root = this.rootOf(file);
    const subject = root !== undefined ? slashPath(path.relative(root, path.resolve(file))) || "." : slashPath(path.resolve(file));
    const effect = this.check("read", subject).effect;
    return effect === "deny" || effect === "ask";
  }

  /**
   * True when any read deny or ask rule exists, so a search or listing may have left files out.
   * It depends only on the rules, never on what a search found (that would reveal hidden files).
   */
  hasReadLimits(): boolean {
    return this.allLayers.some((l) => ruleEntries(l).some((e) => e.tool === "read" && e.effect !== "allow"));
  }

  /** Allows without queueing unless a rule denies (refused) or asks (prompts, once or deny). */
  private byRule(tool: RuleTool, subject: string, req: Omit<PromptRequest, "options">): Promise<Decision> {
    const hit = this.check(tool, subject);
    if (hit.effect === "deny") return Promise.resolve(ruleDeny(hit));
    if (hit.effect !== "ask") return Promise.resolve(ALLOW);
    return this.serial(async () => decide(await this.ask({ ...req, options: [{ value: "once", label: "Allow once" }, DENY] })));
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

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A command part as the program may see it, for checking deny and ask rules against: quotes
 * removed from every word (PowerShell strips them: `git 'push'` runs `git push`), the program
 * without its path or extension (`C:\git\bin\git.exe` → `git`), and for git, each way the global
 * options before the subcommand could end (`git -C repo --no-pager push` → … `git push`).
 */
function ruleForms(part: string): string[] {
  const w = words(part).map((x) => x.replace(/["']/g, ""));
  if (w.length === 0) return [];
  const program = commandName(w[0]);
  const rest = w.slice(1);
  if (program !== "git") return [[program, ...rest].join(" ")];
  // Any word after an option could be that option's value (`--attr-source HEAD`, or an option a
  // later git adds), so every place the subcommand could start is tried: the word after each
  // option, and the one after that when the next word isn't itself an option.
  const starts = new Set([0]);
  let i = 0;
  while (i < rest.length && rest[i].startsWith("-")) {
    starts.add(i + 1);
    if (i + 1 < rest.length && !rest[i + 1].startsWith("-")) {
      starts.add(i + 2);
      i += 2;
    } else i += 1;
  }
  return [...starts].map((k) => [program, ...rest.slice(k)].join(" "));
}

/** `/auto on` (and the gate) in a folder that isn't trusted. */
export const AUTO_NEEDS_TRUST = "Auto-approve needs a trusted folder.";
/** How `/permissions` shows the saved auto-approve mode and "Always allow edits". */
const AUTO_PATTERN = "auto-approve (saved)";
const EDITS_PATTERN = "all edits inside the project folder";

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
