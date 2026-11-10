import { EventEmitter } from "node:events";
import { Box, render, Text } from "ink";
import { describe, expect, it } from "vitest";
import { RENDER_OPTIONS } from "./renderOptions";

/** A tiny terminal: text, newlines (scrolling at the bottom) and the cursor/erase CSI sequences Ink uses. */
class FakeTerminal extends EventEmitter {
  readonly isTTY = true;
  screen: string[];
  private r = 0;
  private c = 0;
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    super();
    this.screen = Array.from({ length: rows }, () => "");
  }
  private newline() {
    this.c = 0;
    if (++this.r >= this.rows) {
      this.screen.shift();
      this.screen.push("");
      this.r = this.rows - 1;
    }
  }
  write(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\x1b") {
        const m = /^\x1b\[(\??)([\d;]*)([A-Za-z])/.exec(s.slice(i));
        if (!m) continue;
        i += m[0].length - 1;
        if (m[1]) continue; // modes (cursor show/hide)
        const n = m[2] === "" ? 1 : Number(m[2].split(";")[0]) || 1;
        const cmd = m[3];
        if (cmd === "A") this.r = Math.max(0, this.r - n);
        else if (cmd === "B") this.r = Math.min(this.rows - 1, this.r + n);
        else if (cmd === "E") [this.r, this.c] = [Math.min(this.rows - 1, this.r + n), 0];
        else if (cmd === "F") [this.r, this.c] = [Math.max(0, this.r - n), 0];
        else if (cmd === "G") this.c = n - 1;
        else if (cmd === "H" || cmd === "f") [this.r, this.c] = [0, 0];
        else if (cmd === "K") this.screen[this.r] = this.screen[this.r].slice(0, this.c);
        else if (cmd === "J" && m[2] === "2") this.screen = this.screen.map(() => "");
      } else if (ch === "\n") this.newline();
      else if (ch === "\r") this.c = 0;
      else if (ch >= " ") {
        const line = this.screen[this.r].padEnd(this.c);
        this.screen[this.r] = line.slice(0, this.c) + ch + line.slice(this.c + 1);
        this.c++;
      }
    }
    return true;
  }
}

const inCi = ["CI", "CONTINUOUS_INTEGRATION", "BUILD_NUMBER", "RUN_ID"].some((k) => k in process.env);
const tick = () => new Promise((r) => setTimeout(r, 80));

function Screen({ n }: { n: number }) {
  // One row short of the terminal, like the App (CHROME_ROWS keeps a spare row).
  const rows = ["HEADER", "----", `body ${n}`, "-", "----", `input ${n}`, "footer"];
  return (
    <Box flexDirection="column">
      {rows.map((r, i) => (
        <Text key={i}>{r}</Text>
      ))}
    </Box>
  );
}

describe("RENDER_OPTIONS", () => {
  // Ink renders nothing until exit under CI, so there is no frame to look at there.
  it.skipIf(inCi)("redraws a screen-high frame in place when it changes", async () => {
    const term = new FakeTerminal(30, 8);
    const app = render(<Screen n={1} />, { ...RENDER_OPTIONS, stdout: term as unknown as NodeJS.WriteStream });
    await tick();
    for (const n of [2, 3, 4]) {
      app.rerender(<Screen n={n} />);
      await tick();
    }
    expect(term.screen.slice(0, 7)).toEqual(["HEADER", "----", "body 4", "-", "----", "input 4", "footer"]);
    app.unmount();
  });
});
