// /export: the open session as a Markdown file in the project folder, written through the same
// permission gate as an edit (so deny rules, the prompt and session approvals all apply).

import fs from "node:fs";
import path from "node:path";
import { exportMarkdown } from "../../../src/engine/export";
import type { Message } from "../../../src/engine/types";
import type { PermissionGate } from "../permissions/types";
import { makeDiff } from "../tools/diff";
import { writeTextFile } from "../tools/textfile";

const pad = (n: number) => String(n).padStart(2, "0");

/** `zeechat-<yyyy-mm-dd>-<slug>.md`: the slug is the title's lower-case words joined by `-` (≤ 40 chars), `session` when empty. */
export function exportFileName(title: string | undefined, now: Date): string {
  const words = (title ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let slug = words.join("-").slice(0, 40).replace(/-+$/, "");
  if (!slug) slug = "session";
  return `zeechat-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${slug}.md`;
}

/** `name` if free in `dir`, else `name-2.md`, `name-3.md`, ... (never overwrites an earlier export). */
function freeName(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem}-${n}${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
}

export interface ExportDeps {
  folder: string;
  gate: PermissionGate;
  id: string;
  title: string | undefined;
  createdAt: number;
  providerId: string;
  modelId: string;
  messages: Message[];
  /** Masks secrets: nothing unmasked is written to the export. */
  mask(text: string): string;
  now?: () => Date;
}

/** Returns the notice text: where the file went, or why nothing was written. */
export async function exportSession(d: ExportDeps): Promise<string> {
  if (d.messages.length === 0) return "Nothing to export yet.";
  const now = (d.now ?? (() => new Date()))();
  const name = freeName(d.folder, exportFileName(d.title, now));
  const abs = path.join(d.folder, name);
  const text = d.mask(
    exportMarkdown(
      {
        id: d.id,
        title: d.title ?? "Session",
        createdAt: d.createdAt,
        updatedAt: now.getTime(),
        providerId: d.providerId,
        modelId: d.modelId,
        pinned: false,
        archived: false,
      },
      d.messages,
    ),
  );
  const decision = await d.gate.askEdit(abs, makeDiff(name, "", text).diff, "write");
  if (decision.kind === "deny") return "Export cancelled.";
  await writeTextFile(abs, text, { bom: false });
  return `Exported to ${name}.`;
}
