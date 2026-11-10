// Turns picked/dropped/pasted files into message parts via the Rust extractor.

import { open } from "@tauri-apps/plugin-dialog";
import { files, toAppError, type Extracted } from "./ipc";
import type { Part } from "./types";

export const ACCEPTED_EXTENSIONS = [
  "png", "jpg", "jpeg", "gif", "webp",
  "pdf", "docx", "txt", "md", "markdown", "csv", "json", "xml", "yaml", "yml", "html", "htm", "log",
  "py", "js", "ts", "tsx", "jsx", "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift",
  "sh", "ps1", "bat", "sql", "toml", "ini", "cfg", "env", "css", "scss", "vue", "svelte",
];

/** Matches `files::MAX_ATTACHMENT_BYTES` in the Rust core. */
export const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

export interface AttachmentResult {
  parts: Part[];
  errors: string[];
}

export function partFromExtracted(x: Extracted): Part {
  if (x.type === "image") return { type: "image", mime: x.mime, data: x.data, name: x.name };
  return { type: "file", name: x.name, mime: x.mime, text: x.text, size: x.size };
}

async function collect(tasks: Array<Promise<Extracted>>): Promise<AttachmentResult> {
  const settled = await Promise.allSettled(tasks);
  const parts: Part[] = [];
  const errors: string[] = [];
  for (const s of settled) {
    if (s.status === "fulfilled") parts.push(partFromExtracted(s.value));
    else errors.push(toAppError(s.reason).message);
  }
  return { parts, errors };
}

/** Where a picked/dropped file part came from (kept outside the part so it is never persisted). */
const sourcePaths = new WeakMap<Part, string>();

/** The file a part was read from, when it came from disk ("Index instead of pasting" re-reads it in full). */
export const sourcePathOf = (p: Part) => sourcePaths.get(p);

export async function partsFromPaths(paths: string[]): Promise<AttachmentResult> {
  const settled = await Promise.allSettled(paths.map((p) => files.extractFile(p)));
  const parts: Part[] = [];
  const errors: string[] = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") {
      const part = partFromExtracted(s.value);
      sourcePaths.set(part, paths[i]);
      parts.push(part);
    } else errors.push(toAppError(s.reason).message);
  });
  return { parts, errors };
}

export async function pickFiles(): Promise<AttachmentResult> {
  const selected = await open({
    multiple: true,
    title: "Attach files",
    filters: [
      { name: "Documents & images", extensions: ACCEPTED_EXTENSIONS },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (!selected) return { parts: [], errors: [] };
  const paths = Array.isArray(selected) ? selected : [selected];
  return partsFromPaths(paths.map((p) => (typeof p === "string" ? p : String(p))));
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

/** Browser `File` objects (paste or HTML drag-drop) → parts. */
export function partsFromFiles(list: File[]): Promise<AttachmentResult> {
  return collect(
    list.map(async (f) => {
      if (f.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `${f.name || "This file"} is too large (${(f.size / (1024 * 1024)).toFixed(1)} MB). The limit is ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`,
        );
      }
      const buf = new Uint8Array(await f.arrayBuffer());
      return files.extractBytes(f.name || "pasted", f.type || "", toBase64(buf));
    }),
  );
}

export function filesFromDataTransfer(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const out: File[] = [];
  if (dt.items?.length) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  if (!out.length && dt.files?.length) out.push(...Array.from(dt.files));
  return out;
}
