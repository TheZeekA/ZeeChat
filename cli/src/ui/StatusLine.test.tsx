import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STATUS_WORDS, StatusLine, elapsedText, pickWord, statusWordList } from "./StatusLine";
import { SPINNER_FRAMES } from "./Spinner";
import { ThemeProvider } from "../theme/context";
import { DEFAULT_THEME as scarlet } from "../theme/builtin";


/** Advances fake time in small steps so effects, interval ticks and the throttled Ink renders all run. */
const run = async (ms: number) => {
  for (let t = 0; t < ms; t += 10) await vi.advanceTimersByTimeAsync(10);
};

const FANCY = SPINNER_FRAMES.fancy;
const wordOf = (frame: string | undefined) => (frame ?? "").match(/^\S+ (.+?)… /)?.[1] ?? "";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("elapsedText", () => {
  it("formats seconds, then minutes", () => {
    expect(elapsedText(0)).toBe("0s");
    expect(elapsedText(12_400)).toBe("12s");
    expect(elapsedText(59_999)).toBe("59s");
    expect(elapsedText(65_000)).toBe("1m 05s");
    expect(elapsedText(600_000)).toBe("10m 00s");
  });
});

describe("words", () => {
  it("has about 40 distinct words", () => {
    expect(STATUS_WORDS.length).toBeGreaterThanOrEqual(38);
    expect(new Set(STATUS_WORDS).size).toBe(STATUS_WORDS.length);
  });
  it("pickWord never returns the previous word", () => {
    for (let i = 0; i < 200; i++) expect(pickWord(["a", "b", "c"], "b")).not.toBe("b");
    expect(pickWord(["only"], "only")).toBe("only");
  });
  it("sanitises a custom list; empty falls back to the default", () => {
    expect(statusWordList(["a‮b⁧c", "😀".repeat(50)])).toEqual(["abc", "😀".repeat(40)]);
    expect(statusWordList(["  Hi\x1b[31m there ", "", "   ", "x".repeat(60)])).toEqual(["Hi[31m there", "x".repeat(40)]);
    expect(statusWordList([])).toBe(STATUS_WORDS);
    expect(statusWordList(["", " "])).toBe(STATUS_WORDS);
    expect(statusWordList(true)).toBe(STATUS_WORDS);
  });
});

describe("StatusLine", () => {
  it("shows spinner, word, elapsed and the stop key", () => {
    const r = render(<StatusLine stopKey="Ctrl+Q" />);
    expect(r.lastFrame()).toMatch(/^⠋ [A-Za-z ]+… 0s · Ctrl\+Q to stop$/);
    r.unmount();
  });

  it("advances the spinner every 150 ms and counts elapsed time", async () => {
    const r = render(<StatusLine words={["Pondering"]} />);
    expect(r.lastFrame()).toContain(`${FANCY[0]} Pondering… 0s`);
    await run(240);
    expect(r.lastFrame()).toContain(`${FANCY[1]} Pondering…`);
    await run(150 * 8);
    expect(r.lastFrame()).toContain(`${FANCY[9]} Pondering… 1s`);
    await run(150);
    expect(r.lastFrame()).toContain(`${FANCY[0]} Pondering…`);
    r.unmount();
  });

  it("changes the word every 4 s, never repeating consecutively", async () => {
    const r = render(<StatusLine words={["A", "B", "C"]} />);
    let prev = wordOf(r.lastFrame());
    expect(prev).not.toBe("");
    await run(3_800);
    expect(wordOf(r.lastFrame())).toBe(prev);
    for (let i = 0; i < 30; i++) {
      await run(4_000);
      const next = wordOf(r.lastFrame());
      expect(next).not.toBe("");
      expect(next).not.toBe(prev);
      prev = next;
    }
    r.unmount();
  });

  it("shows 1m 05s past a minute", async () => {
    const r = render(<StatusLine words={["X"]} />);
    await run(65_220);
    expect(r.lastFrame()).toContain("1m 05s · Esc to stop");
    r.unmount();
  });

  it("uses | / - \ every 250 ms in the ASCII glyph set", async () => {
    const r = render(
      <ThemeProvider theme={scarlet} depth={16} background="dark" ascii>
        <StatusLine words={["Pondering"]} />
      </ThemeProvider>,
    );
    expect(r.lastFrame()).toContain("| Pondering... 0s");
    await run(150);
    expect(r.lastFrame()).toContain("| Pondering...");
    await run(320);
    expect(r.lastFrame()).toContain("/ Pondering...");
    await run(250);
    expect(r.lastFrame()).toContain("- Pondering...");
    await run(250);
    expect(r.lastFrame()).toContain("\\ Pondering...");
    r.unmount();
  });

  it("status_words false: static text and no timers", async () => {
    const before = vi.getTimerCount();
    const r = render(<StatusLine words={false} />);
    expect(r.lastFrame()).toBe("Working…  Esc to stop");
    expect(vi.getTimerCount()).toBe(before);
    await run(10_000);
    expect(r.lastFrame()).toBe("Working…  Esc to stop");
    r.unmount();
  });

  it("uses a custom, sanitised list", async () => {
    const r = render(<StatusLine words={["Zig\x07zag", "", "Zig\x07zag"]} />);
    expect(r.lastFrame()).toContain("Zigzag…");
    r.unmount();
  });

  it("progress replaces the word", () => {
    const r = render(<StatusLine live={{ progress: { processed: 45, total: 100 } } as never} words={["Pondering"]} />);
    expect(r.lastFrame()).toContain("Reading the prompt 45% · 0s · Esc to stop");
    expect(r.lastFrame()).not.toContain("Pondering");
    r.unmount();
  });

  it("clears its interval on unmount", async () => {
    const before = vi.getTimerCount();
    const set = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    const r = render(<StatusLine />);
    expect(set).toHaveBeenCalled();
    const ids = set.mock.results.map((x) => x.value);
    expect(clear).not.toHaveBeenCalledWith(ids[0]);
    r.unmount();
    expect(clear).toHaveBeenCalledWith(ids[0]);
    await run(100);
    expect(vi.getTimerCount()).toBe(before);
  });
});
