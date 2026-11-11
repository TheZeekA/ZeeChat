import { describe, expect, it } from "vitest";
import type { Message } from "../../../src/engine/types";
import { GLYPHS } from "../theme/glyphs";
import { plain, textWidth } from "./lines";
import { entryLines, type Entry } from "./Transcript";

const reply = (text: string, id = "a"): Entry => ({
  kind: "assistant",
  id,
  msg: { id, conversationId: "s", role: "assistant", createdAt: 1, parts: [{ type: "text", text }] } as Message,
});

describe("assistant text in the transcript", () => {
  it("is indented two columns, level with the user's text after its marker", () => {
    const user = entryLines({ kind: "user", id: "u1", text: "hello" }, 60, undefined, GLYPHS.fancy).map(plain);
    expect(user[0]).toBe("● hello".replace("●", GLYPHS.fancy.marker));
    const rows = entryLines(reply("Hi there\n\n- one\n- two"), 60, undefined, GLYPHS.fancy).map(plain);
    expect(rows).toEqual(["  Hi there", "", "  • one", "  • two", ""]);
  });

  it("wraps list items with a hanging indent inside the gutter and keeps rows within the width", () => {
    const md = "**Core features**\n\n1. **Folder scanning** – picks a folder, walks it recursively and lists every file in it\n2. short";
    const rows = entryLines(reply(md), 40, undefined, GLYPHS.fancy).map(plain);
    expect(rows[0]).toBe("  Core features");
    expect(rows[2]).toMatch(/^ {2}1\. Folder scanning/);
    expect(rows[3]).toMatch(/^ {5}\S/);
    for (const r of rows) expect(textWidth(r)).toBeLessThanOrEqual(40);
    // The item wrapped, so the items are spaced.
    expect(rows[rows.length - 2]).toBe("  2. short");
  });

  it("reads tui.text_width from the view: 100 by default, 0 is the whole width", () => {
    const words = Array.from({ length: 60 }, () => "word").join(" ");
    const wide = (textWidth?: number) => entryLines(reply(words, `w${textWidth}`), 200, { thinking: "collapsed", flipped: new Set(), ...(textWidth !== undefined ? { textWidth } : {}) }, GLYPHS.fancy).map(plain).filter(Boolean);
    expect(Math.max(...wide().map(textWidth))).toBeLessThanOrEqual(102);
    expect(wide().length).toBe(3);
    expect(Math.max(...wide(60).map(textWidth))).toBeLessThanOrEqual(62);
    expect(wide(0)).toHaveLength(2);
    expect(textWidth(wide(0)[0])).toBeGreaterThan(102);
  });

  it("leaves notices and the user's lines where they were", () => {
    expect(entryLines({ kind: "notice", id: "n", text: "note" }, 40).map(plain)).toEqual(["note", ""]);
    expect(entryLines({ kind: "stopped", id: "s" }, 40).map(plain)[0].startsWith(" ")).toBe(false);
  });
});
