import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { BUILTIN_THEMES } from "./builtin";
import { detectBackground } from "./background";
import { ThemeProvider, useGlyphs, useTheme } from "./context";
import type { Role } from "./roles";
import { glyphs } from "./glyphs";
import { plain } from "../ui/lines";
import { ToolLine, type ToolCall } from "../ui/ToolLine";
import { entryLines } from "../ui/Transcript";

function Probe({ roles }: { roles: Role[] }) {
  const t = useTheme();
  const g = useGlyphs();
  return <Text>{roles.map((r) => `${r}=${t(r) ?? "default"}`).join(" ") + ` bullet=${g.bullet}`}</Text>;
}

const theme = (name: string) => BUILTIN_THEMES.find((t) => t.name === name)!;

describe("ThemeProvider / useTheme", () => {
  it("without a provider: scarlet, full colour, dark, fancy glyphs (round 1's look)", () => {
    const { lastFrame } = render(<Probe roles={["accent", "text", "diff_add", "warning"]} />);
    expect(lastFrame()).toBe("accent=#FF1744 text=default diff_add=green warning=yellow bullet=●");
  });

  it("maps to the depth and picks the background's variant", () => {
    const { lastFrame } = render(
      <ThemeProvider theme={theme("scarlet")} depth={16} background="light" ascii>
        <Probe roles={["accent", "error", "warning"]} />
      </ThemeProvider>,
    );
    expect(lastFrame()).toBe("accent=redBright error=red warning=red bullet=*");
  });

  it("256 colours", () => {
    const { lastFrame } = render(
      <ThemeProvider theme={theme("ocean")} depth={256} background="dark">
        <Probe roles={["accent"]} />
      </ThemeProvider>,
    );
    expect(lastFrame()).toMatch(/^accent=ansi256\(\d+\) bullet=●$/);
  });
});

describe("glyphs through the UI", () => {
  const edit: ToolCall = {
    type: "tool_call",
    id: "1",
    name: "edit",
    args: { path: "src/a.ts", old_string: "a", new_string: "b" },
    status: "done",
    result: "Edited src/a.ts: +3 −1 lines",
  } as ToolCall;

  it("ascii set on the tool line and the @file line", () => {
    const { lastFrame } = render(
      <ThemeProvider theme={theme("scarlet")} depth={16} background="dark" ascii>
        <ToolLine call={edit} />
      </ThemeProvider>,
    );
    expect(lastFrame()).toMatch(/^\* edit\s+src\/a\.ts\s+\+3 -1$/);
    const lines = entryLines({ kind: "user", id: "u", text: "hi", attachments: ["a.txt (3 lines)"] }, 40, false, glyphs(true));
    expect(lines.map(plain)).toEqual(["> hi", "  + a.txt (3 lines)", ""]);
  });

  it("fancy set by default", () => {
    expect(render(<ToolLine call={edit} />).lastFrame()).toMatch(/^● edit\s+src\/a\.ts\s+\+3 −1$/);
  });
});

class FakeIn extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  paused = false;
  setRawMode(on: boolean) {
    this.raw.push(on);
    return this;
  }
  resume() {
    this.paused = false;
    return this;
  }
  pause() {
    this.paused = true;
    return this;
  }
  setEncoding() {
    return this;
  }
}

function fakeOut(onWrite: (s: string) => void) {
  return { isTTY: true, write: (s: string) => (onWrite(s), true) };
}

describe("detectBackground", () => {
  it("dark without asking outside Windows Terminal", async () => {
    const stdin = new FakeIn();
    const writes: string[] = [];
    expect(await detectBackground({ env: {}, stdin, stdout: fakeOut((s) => writes.push(s)) })).toBe("dark");
    expect(writes).toEqual([]);
  });

  it("asks with OSC 11 in Windows Terminal and reads a light reply", async () => {
    const stdin = new FakeIn();
    const stdout = fakeOut((s) => {
      expect(s).toBe("\x1b]11;?\x1b\\");
      setTimeout(() => stdin.emit("data", Buffer.from("\x1b]11;rgb:ffff/ffff/fefe\x1b\\")), 5);
    });
    expect(await detectBackground({ env: { WT_SESSION: "1" }, stdin, stdout })).toBe("light");
    expect(stdin.raw).toEqual([true, false]);
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.paused).toBe(true);
  });

  it("a dark reply ending in BEL", async () => {
    const stdin = new FakeIn();
    const stdout = fakeOut(() => setTimeout(() => stdin.emit("data", "\x1b]11;rgb:0c0c/0c0c/0c0c\x07"), 5));
    expect(await detectBackground({ env: { WT_SESSION: "1" }, stdin, stdout })).toBe("dark");
  });

  it("no reply within the time limit: dark, and the listener is gone", async () => {
    const stdin = new FakeIn();
    const t0 = Date.now();
    expect(await detectBackground({ env: { WT_SESSION: "1" }, stdin, stdout: fakeOut(() => {}), timeoutMs: 40 })).toBe("dark");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(stdin.listenerCount("data")).toBe(0);
  });
});
