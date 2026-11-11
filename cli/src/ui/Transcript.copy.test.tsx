import { describe, expect, it } from "vitest";
import type { Message } from "../../../src/engine/types";
import { GLYPHS } from "../theme/glyphs";
import { plain } from "./lines";
import { DEFAULT_VIEW, blockAt, transcriptLines, type Entry } from "./Transcript";

const reply = (text: string, id: string): Entry => ({
  kind: "assistant",
  id,
  msg: { id, conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text }] } as Message,
});

const LONG = "const long = '" + "a".repeat(60) + "';";
const MD = `Intro\n\n\`\`\`ts\nshort\n${LONG}\n\`\`\`\n\nafter`;
const drawn = () => transcriptLines([reply(MD, "r")], 40, { ...DEFAULT_VIEW, copyHint: "click to copy" }, GLYPHS.fancy);

describe("blockAt", () => {
  it("tags every row of the block, wrapped rows included, and keeps the raw text", () => {
    const { lines, codes } = drawn();
    expect(codes).toHaveLength(1);
    expect(codes[0].code).toBe(`short\n${LONG}`);
    const t = lines.map(plain);
    const first = t.findIndex((r) => r.includes("┌"));
    const last = t.findIndex((r) => r.includes("└"));
    expect(last - first).toBeGreaterThanOrEqual(4); // header, short, the long line over 2+ rows, bottom
    for (let i = first; i <= last; i++) expect(lines[i].find((s) => s.block)?.block).toBe(codes[0].id);
    expect(lines[first - 1].find((s) => s.block)).toBeUndefined();
    expect(lines[last + 1].find((s) => s.block)).toBeUndefined();
  });

  it("maps a click row to the block at the bottom and when scrolled, and ignores clicks outside", () => {
    const { lines, codes } = drawn();
    const t = lines.map(plain);
    const first = t.findIndex((r) => r.includes("┌"));
    const last = t.findIndex((r) => r.includes("└"));
    const cont = first + 3;
    expect(t[first + 2]).toContain("const long");
    expect(t[cont]).not.toContain("const long"); // the rest of the long line, wrapped
    
    const height = last - first + 3;
    const id = codes[0].id;
    const view = (top: number | null) => ({ height, top, width: 40, rowOffset: 3, inset: 1 });
    const at = (top: number | null, line: number, x = 5) => {
      const shownFirst = top === null ? Math.max(0, lines.length - height) : top;
      return blockAt(lines, view(top), x, 3 + line - shownFirst);
    };
    // Scrolled so the block is in the middle of the view.
    const top = first - 1;
    expect(at(top, top)).toBeUndefined(); // the blank row above the header
    expect(at(top, first)).toBe(id); // header
    expect(at(top, first + 1)).toBe(id);
    expect(at(top, cont)).toBe(id); // wrapped continuation
    expect(at(top, last)).toBe(id); // bottom edge
    expect(at(top, last + 1)).toBeUndefined();
    // Following the bottom (top null): the last rows are shown, the block is above or inside them.
    const bottomFirst = lines.length - height;
    for (let i = bottomFirst; i < lines.length; i++) expect(at(null, i)).toBe(i >= first && i <= last ? id : undefined);
    // Scrolled to the very top.
    expect(at(0, first)).toBe(first < height ? id : undefined);
    // Outside the transcript: above and below its rows, the padding columns, past its width.
    expect(blockAt(lines, view(top), 5, 2)).toBeUndefined();
    expect(blockAt(lines, view(top), 5, 3 + height)).toBeUndefined();
    expect(blockAt(lines, view(top), 1, 4)).toBeUndefined();
    expect(blockAt(lines, view(top), 42, 4)).toBeUndefined();
    expect(blockAt(lines, view(top), 41, 4)).toBe(id);
    expect(blockAt(lines, view(top), 2, 4)).toBe(id);
  });
});
