// Per-folder "always allow" shell commands and MCP tools, persisted in `<data dir>\cli\permissions.json`
// as `{ "<lower-case abs folder>": { "shell": string[], "mcp"?: string[],
// "exact"?: { "powershell"?: string[], "cmd"?: string[], "other"?: string[] }, "edits"?: true, "auto"?: true } }`. Older files (no `mcp`, `exact`, `edits` or `auto`) load as they
// are; each optional key is written only for a folder that has it.

import fs from "node:fs/promises";
import path from "node:path";

interface FolderRules {
  shell: string[];
  mcp?: string[];
  /**
   * Whole commands allowed verbatim ("Always allow this exact command"), stored normalised (see
   * `exactCommand`), per shell family: the same text means different things in PowerShell and cmd.
   */
  exact?: Partial<Record<ExactFamily, string[]>>;
  /** "Always allow edits in this project": every edit and write inside the folder. */
  edits?: true;
  /** Auto-approve mode (`/auto on`). */
  auto?: true;
}

/** The shell family an exact approval was given in (the gate's `ShellFamily`). */
export type ExactFamily = "powershell" | "cmd" | "other";
export const EXACT_FAMILIES: readonly ExactFamily[] = ["powershell", "cmd", "other"];

/**
 * `exact` as saved: `{ "<family>": string[] }`. A flat list (an early build of this feature) didn't
 * record the shell, so it is dropped rather than guessed.
 */
function exactOf(v: unknown): FolderRules["exact"] {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: NonNullable<FolderRules["exact"]> = {};
  for (const f of EXACT_FAMILIES) {
    const list = strings((v as Record<string, unknown>)[f]);
    if (list?.length) out[f] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((r): r is string => typeof r === "string" && r.trim() !== "") : undefined;

export function folderKey(folder: string): string {
  return path.resolve(folder).toLowerCase();
}

export class PermissionStore {
  private data: Record<string, FolderRules> = {};
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** Reads the file. Missing means empty; a corrupt file is renamed to `.bad` and treated as empty. */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.data = {};
        return;
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      await fs.rename(this.file, this.file + ".bad");
      this.data = {};
      return;
    }
    const data: Record<string, FolderRules> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as { shell?: unknown; mcp?: unknown; exact?: unknown; edits?: unknown; auto?: unknown } | null;
      const shell = strings(v?.shell);
      const mcp = strings(v?.mcp);
      const exact = exactOf(v?.exact);
      // Only `true` turns these on: a hand-edited "yes" or 1 is not an approval.
      const edits = v?.edits === true;
      const auto = v?.auto === true;
      if (!shell && !mcp && !exact && !edits && !auto) continue;
      data[key.toLowerCase()] = {
        shell: shell ?? [],
        ...(mcp?.length ? { mcp } : {}),
        ...(exact ? { exact } : {}),
        ...(edits ? { edits: true as const } : {}),
        ...(auto ? { auto: true as const } : {}),
      };
    }
    this.data = data;
  }

  rules(folder: string): string[] {
    return [...(this.data[folderKey(folder)]?.shell ?? [])];
  }

  /** Adds rules (deduplicated, in order) and writes the file atomically. */
  async addRules(folder: string, rules: string[]): Promise<void> {
    const key = folderKey(folder);
    const entry = (this.data[key] ??= { shell: [] });
    for (const r of rules) {
      const rule = r.trim();
      if (rule && !entry.shell.includes(rule)) entry.shell.push(rule);
    }
    await this.queueSave();
  }

  /** MCP tools always allowed in `folder`. */
  mcpRules(folder: string): string[] {
    return [...(this.data[folderKey(folder)]?.mcp ?? [])];
  }

  /** "Always allow this tool in this project". */
  async addMcpRule(folder: string, tool: string): Promise<void> {
    const name = tool.trim();
    if (!name) return;
    const entry = (this.data[folderKey(folder)] ??= { shell: [] });
    const mcp = (entry.mcp ??= []);
    if (mcp.includes(name)) return;
    mcp.push(name);
    await this.queueSave();
  }

  /** Whole commands always allowed in `folder` under `family`'s shell, exactly as saved (normalised text). */
  exactRules(folder: string, family: ExactFamily): string[] {
    return [...(this.data[folderKey(folder)]?.exact?.[family] ?? [])];
  }

  /** "Always allow this exact command in this project" for `family`: `command` should already be normalised. */
  async addExact(folder: string, family: ExactFamily, command: string): Promise<void> {
    if (!command) return;
    const entry = (this.data[folderKey(folder)] ??= { shell: [] });
    const list = ((entry.exact ??= {})[family] ??= []);
    if (list.includes(command)) return;
    list.push(command);
    await this.queueSave();
  }

  /** Removes one exact approval (from `/permissions`); one that isn't there changes nothing. */
  async removeExact(folder: string, family: ExactFamily, command: string): Promise<void> {
    const entry = this.data[folderKey(folder)];
    const list = entry?.exact?.[family];
    const i = list?.indexOf(command) ?? -1;
    if (!entry?.exact || !list || i < 0) return;
    list.splice(i, 1);
    if (list.length === 0) delete entry.exact[family];
    if (Object.keys(entry.exact).length === 0) delete entry.exact;
    await this.queueSave();
  }

  /** "Always allow edits in this project" is saved for `folder`. */
  edits(folder: string): boolean {
    return this.data[folderKey(folder)]?.edits === true;
  }

  async setEdits(folder: string, on: boolean): Promise<void> {
    await this.setFlag(folder, "edits", on);
  }

  /** Auto-approve mode is saved as on for `folder`. */
  auto(folder: string): boolean {
    return this.data[folderKey(folder)]?.auto === true;
  }

  async setAuto(folder: string, on: boolean): Promise<void> {
    await this.setFlag(folder, "auto", on);
  }

  private async setFlag(folder: string, flag: "edits" | "auto", on: boolean): Promise<void> {
    const key = folderKey(folder);
    if ((this.data[key]?.[flag] === true) === on) return;
    const entry = (this.data[key] ??= { shell: [] });
    if (on) entry[flag] = true;
    else delete entry[flag];
    await this.queueSave();
  }

  /** Removes one saved rule (from `/permissions`); a rule that isn't there changes nothing. */
  async removeRule(folder: string, kind: "shell" | "mcp", rule: string): Promise<void> {
    const entry = this.data[folderKey(folder)];
    const list = kind === "shell" ? entry?.shell : entry?.mcp;
    const i = list?.indexOf(rule) ?? -1;
    if (!entry || !list || i < 0) return;
    list.splice(i, 1);
    if (entry.mcp?.length === 0) delete entry.mcp;
    await this.queueSave();
  }

  private async queueSave(): Promise<void> {
    const run = this.writing.then(() => this.save());
    this.writing = run.catch(() => {});
    await run;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2) + "\n", "utf8");
      await fs.rename(tmp, this.file);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
}
