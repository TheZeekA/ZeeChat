// What `/copy` and a click on a code block put on the clipboard, and what they say about it.

import { codeBlocks, type CodeBlock } from "./Markdown";

/** Text for the Windows clipboard: line breaks as `\r\n`. */
export const clipboardText = (text: string): string => text.replace(/\r\n?|\n/g, "\r\n");

const lineCount = (text: string) => (text === "" ? 0 : text.split("\n").length);
const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** `Copied 12 lines (typescript).` / `Copied 1 line.` */
export function copiedBlockNotice(b: Pick<CodeBlock, "code" | "lang">): string {
  return `Copied ${lines(lineCount(b.code))}${b.lang ? ` (${b.lang})` : ""}.`;
}

export type CopyPlan = { ok: true; text: string; notice: string } | { ok: false; notice: string; tone: "info" | "warn" };

/**
 * `/copy [N | all]` against the latest assistant reply's Markdown (undefined: there is none yet):
 * nothing → its last code block; `N` → the Nth (1-based); `all` → the whole reply.
 */
export function planCopy(arg: string, reply: string | undefined): CopyPlan {
  const a = arg.trim().toLowerCase();
  if (a !== "" && a !== "all" && !/^\d+$/.test(a)) return { ok: false, tone: "warn", notice: `/copy takes a block number, "all" or nothing, not "${arg.trim()}".` };
  if (reply === undefined || reply.trim() === "") return { ok: false, tone: "info", notice: "Nothing to copy yet." };
  if (a === "all") return { ok: true, text: reply, notice: `Copied the whole reply (${lines(lineCount(reply))}).` };
  const blocks = codeBlocks(reply);
  if (blocks.length === 0) return { ok: false, tone: "info", notice: "No code in the last reply." };
  const n = a === "" ? blocks.length : Number(a);
  const b = blocks[n - 1];
  if (!b) return { ok: false, tone: "info", notice: `There's no code block ${a} (the last reply has ${blocks.length}).` };
  return { ok: true, text: b.code, notice: copiedBlockNotice(b) };
}
