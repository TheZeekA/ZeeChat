// The terminal's own small state, `<data dir>\cli\state.json`: the model last used and the
// one-time tips already shown.

import fs from "node:fs/promises";
import path from "node:path";

export interface ModelRef {
  providerId: string;
  modelId: string;
}

interface StateFile {
  lastModel?: ModelRef;
  tipsShown?: string[];
}

const isModelRef = (v: unknown): v is ModelRef =>
  !!v && typeof v === "object" && typeof (v as ModelRef).providerId === "string" && typeof (v as ModelRef).modelId === "string";

/** Writes `text` (or raw bytes) to `file` atomically: a temp file beside it, then a rename. */
export async function writeFileAtomic(file: string, text: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, text, typeof text === "string" ? "utf8" : undefined);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export class CliState {
  readonly file: string;
  private data: StateFile = {};
  private writing: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "cli", "state.json");
  }

  get lastModel(): ModelRef | undefined {
    return this.data.lastModel;
  }

  /** Reads the file; missing or unreadable means empty (it only holds conveniences). */
  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as unknown;
      const last = (parsed as StateFile | null)?.lastModel;
      const tips = (parsed as StateFile | null)?.tipsShown;
      this.data = {
        ...(isModelRef(last) ? { lastModel: { providerId: last.providerId, modelId: last.modelId } } : {}),
        ...(Array.isArray(tips) ? { tipsShown: tips.filter((t): t is string => typeof t === "string").slice(0, 50) } : {}),
      };
    } catch {
      this.data = {};
    }
  }

  /** Whether a one-time tip was shown before. */
  tipShown(id: string): boolean {
    return this.data.tipsShown?.includes(id) ?? false;
  }

  async markTipShown(id: string): Promise<void> {
    if (this.tipShown(id)) return;
    this.data = { ...this.data, tipsShown: [...(this.data.tipsShown ?? []), id] };
    await this.save();
  }

  async setLastModel(m: ModelRef): Promise<void> {
    this.data = { ...this.data, lastModel: { providerId: m.providerId, modelId: m.modelId } };
    await this.save();
  }

  private async save(): Promise<void> {
    const text = JSON.stringify(this.data, null, 2) + "\n";
    const run = this.writing.then(() => writeFileAtomic(this.file, text));
    this.writing = run.catch(() => {});
    await run;
  }
}
