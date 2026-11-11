// What `/copy` and a click on a code block put on the clipboard, and what they say about it.

import { codeBlocks, type CodeBlock } from "./Markdown";

/** Text for the Windows clipboard: line breaks as `\r\n`. */
export const clipboardText = (text: string): string => text.replace(/\r\n?|\n/g, "\r\n");

const lineCount = (text: string) => (text === "" ? 0 : text.split("\n").length);
const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** `Copied 12 lines (typescript).` / `Copied 1 line.` / `Copied an empty block.` */
export function copiedBlockNotice(b: Pick<CodeBlock, "code" | "lang">): string {
  if (b.code === "") return "Copied an empty block.";
  return `Copied ${lines(lineCount(b.code))}${b.lang ? ` (${b.lang})` : ""}.`;
}

export type CopyPlan = { ok: true; text: string; notice: string } | { ok: false; notice: string; tone: "info" | "warn" };

/**
 * `/copy [N | all]` against the Markdown of the latest turn's assistant text, in order (none: no
 * reply yet): nothing → the last code block; `N` → the Nth (1-based, counted across the whole turn);
 * `all` → the turn's text.
 */
export function planCopy(arg: string, replies: string[]): CopyPlan {
  const a = arg.trim().toLowerCase();
  if (a !== "" && a !== "all" && !/^\d+$/.test(a)) return { ok: false, tone: "warn", notice: `/copy takes a block number, "all" or nothing, not "${arg.trim()}".` };
  const texts = replies.filter((t) => t.trim() !== "");
  if (texts.length === 0) return { ok: false, tone: "info", notice: "Nothing to copy yet." };
  if (a === "all") {
    const all = texts.join("\n\n");
    return { ok: true, text: all, notice: `Copied the whole reply (${lines(lineCount(all))}).` };
  }
  const blocks = texts.flatMap((t) => codeBlocks(t));
  if (blocks.length === 0) return { ok: false, tone: "info", notice: "No code in the last reply." };
  const n = a === "" ? blocks.length : Number(a);
  const b = blocks[n - 1];
  if (!b) return { ok: false, tone: "info", notice: `There's no code block ${a} (the last reply has ${blocks.length}).` };
  return { ok: true, text: b.code, notice: copiedBlockNotice(b) };
}
