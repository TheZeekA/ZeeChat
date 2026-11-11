// Per-folder "always allow" shell commands and MCP tools, persisted in `<data dir>\cli\permissions.json`
// as `{ "<lower-case abs folder>": { "shell": string[], "mcp"?: string[] } }`. Round-1 files (no
// `mcp`) load as they are; `mcp` is written only for a folder that has MCP rules.

import fs from "node:fs/promises";
import path from "node:path";

interface FolderRules {
  shell: string[];
  mcp?: string[];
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
      const v = value as { shell?: unknown; mcp?: unknown } | null;
      const shell = strings(v?.shell);
      const mcp = strings(v?.mcp);
      if (!shell && !mcp) continue;
      data[key.toLowerCase()] = { shell: shell ?? [], ...(mcp?.length ? { mcp } : {}) };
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
