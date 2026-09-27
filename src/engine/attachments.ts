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

export function partsFromPaths(paths: string[]): Promise<AttachmentResult> {
  return collect(paths.map((p) => files.extractFile(p)));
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
