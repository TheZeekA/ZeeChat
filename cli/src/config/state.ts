// The terminal's own small state, `<data dir>\cli\state.json`: the model last used.

import fs from "node:fs/promises";
import path from "node:path";

export interface ModelRef {
  providerId: string;
  modelId: string;
}

interface StateFile {
  lastModel?: ModelRef;
}

const isModelRef = (v: unknown): v is ModelRef =>
  !!v && typeof v === "object" && typeof (v as ModelRef).providerId === "string" && typeof (v as ModelRef).modelId === "string";

/** Writes `text` to `file` atomically: a temp file beside it, then a rename. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, text, "utf8");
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
      this.data = isModelRef(last) ? { lastModel: { providerId: last.providerId, modelId: last.modelId } } : {};
    } catch {
      this.data = {};
    }
  }

  async setLastModel(m: ModelRef): Promise<void> {
    this.data = { ...this.data, lastModel: { providerId: m.providerId, modelId: m.modelId } };
    const text = JSON.stringify(this.data, null, 2) + "\n";
    const run = this.writing.then(() => writeFileAtomic(this.file, text));
    this.writing = run.catch(() => {});
    await run;
  }
}
