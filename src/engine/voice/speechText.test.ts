import { chunkSentences, speakableText } from "./speechText";

describe("speakableText", () => {
  it("strips markup and skips code blocks", () => {
    const md = [
      "# Setup guide",
      "",
      "Install it with **npm** and run `npm start`. See [the docs](https://example.com/docs) for *more*.",
      "",
      "```bash",
      "npm install",
      "npm start",
      "```",
      "",
      "- First item",
      "- Second item [1]",
      "",
      "> A quote",
      "",
      "---",
      "Done ~~not~~!",
    ].join("\n");
    expect(speakableText(md)).toBe(
      "Setup guide\n\nInstall it with npm and run npm start. See the docs for more.\n\nFirst item\nSecond item\n\nA quote\n\nDone not!",
    );
  });

  it("drops an unclosed code fence to the end, reasoning and math blocks", () => {
    expect(speakableText("<think>hmm</think>Answer: $$x^2$$ yes.\n\n```py\nprint(1)")).toBe("Answer: yes.");
  });

  it("reads tables as comma-separated cells", () => {
    expect(speakableText("| Name | Age |\n|---|---|\n| Ann | 3 |")).toBe("Name, Age\nAnn, 3");
  });

  it("keeps snake_case words intact and drops bare URLs and images' URLs", () => {
    expect(speakableText("Set max_tokens to 5. ![logo](a.png) Visit https://x.y/z now.")).toBe("Set max tokens to 5. logo Visit now.");
  });
});

describe("chunkSentences", () => {
  it("splits on sentence ends, merging short ones", () => {
    const text = "Hi. This is the first real sentence of the reply. And here is another fairly long sentence, too! Ok?";
    expect(chunkSentences(text)).toEqual(["Hi. This is the first real sentence of the reply.", "And here is another fairly long sentence, too!", "Ok?"]);
  });

  it("keeps lines (list items) separate", () => {
    expect(chunkSentences("First item is long enough to stand alone here\nSecond item also long enough to stand alone")).toEqual([
      "First item is long enough to stand alone here.",
      "Second item also long enough to stand alone.",
    ]);
    expect(chunkSentences("Title\nA sentence that is long enough to stand alone.")).toEqual(["Title. A sentence that is long enough to stand alone."]);
  });

  it("cuts over-long sentences at clauses or spaces", () => {
    const long = `${"word ".repeat(30)}, ${"more ".repeat(30)}`.trim() + ".";
    const chunks = chunkSentences(long, 100);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);
    expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(long.replace(/\s+/g, " "));
  });

  it("returns nothing for empty text", () => {
    expect(chunkSentences("  \n ")).toEqual([]);
  });
});
