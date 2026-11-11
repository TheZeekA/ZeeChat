import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { BUILTIN_THEMES } from "./builtin";
import { detectBackground, probeBackground } from "./background";
import { isExplicitTheme, LIGHT_CONSOLE_TIP, statusLook, themeColors, ThemeProvider, useGlyphs, useTheme } from "./context";
import type { Role } from "./roles";
import { glyphs } from "./glyphs";
import { plain, segColor } from "../ui/lines";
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
  unshifted: Buffer[] = [];
  unshift(b: Buffer) {
    this.unshifted.push(b);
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

  it("detected vs assumed", async () => {
    expect(await probeBackground({ env: {}, stdin: new FakeIn(), stdout: fakeOut(() => {}) })).toEqual({ background: "dark", detected: false });
    const stdin = new FakeIn();
    const stdout = fakeOut(() => setTimeout(() => stdin.emit("data", "\x1b]11;rgb:0c0c/0c0c/0c0c\x07"), 5));
    expect(await probeBackground({ env: { WT_SESSION: "1" }, stdin, stdout })).toEqual({ background: "dark", detected: true });
  });

  it("keys typed during the probe are handed back to the input; the reply is not", async () => {
    const stdin = new FakeIn();
    const stdout = fakeOut(() => {
      setTimeout(() => stdin.emit("data", "ab"), 2);
      setTimeout(() => stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\c"), 4);
    });
    expect(await probeBackground({ env: { WT_SESSION: "1" }, stdin, stdout })).toEqual({ background: "light", detected: true });
    expect(stdin.unshifted.map((b) => b.toString("latin1"))).toEqual(["abc"]);
  });

  it("a reply under way at the time limit is read to its end, not typed", async () => {
    const stdin = new FakeIn();
    const stdout = fakeOut(() => {
      setTimeout(() => stdin.emit("data", "x\x1b]11;rgb:ffff/ff"), 5);
      setTimeout(() => stdin.emit("data", "ff/ffff\x07"), 80);
    });
    const r = await probeBackground({ env: { WT_SESSION: "1" }, stdin, stdout, timeoutMs: 30 });
    expect(r).toEqual({ background: "light", detected: true });
    expect(stdin.unshifted.map((b) => b.toString("latin1"))).toEqual(["x"]);
  });

  it("an unfinished reply is given up after the late limit, still not typed", async () => {
    const stdin = new FakeIn();
    const stdout = fakeOut(() => setTimeout(() => stdin.emit("data", "\x1b]11;rgb:ff"), 5));
    const r = await probeBackground({ env: { WT_SESSION: "1" }, stdin, stdout, timeoutMs: 20, lateMs: 80 });
    expect(r).toEqual({ background: "dark", detected: false });
    expect(stdin.unshifted).toEqual([]);
    expect(stdin.listenerCount("data")).toBe(0);
  });
});

describe("status text when the background is assumed (R13)", () => {
  function Status() {
    const t = useTheme();
    return <Text>{(["warning", "error", "success"] as const).map((r) => `${r}=${t(r) ?? "default"}/${t(r, { marker: true }) ?? "default"}`).join(" ")}</Text>;
  }

  it("assumed: warning, error and success text is the terminal's own colour; markers keep theirs", () => {
    const { lastFrame } = render(
      <ThemeProvider theme={theme("scarlet")} depth={16} background="dark" plainStatus>
        <Status />
      </ThemeProvider>,
    );
    expect(lastFrame()).toBe("warning=default/yellow error=default/redBright success=default/green");
  });

  it("detected (or a theme chosen on purpose): the theme's colours", () => {
    const { lastFrame } = render(
      <ThemeProvider theme={theme("scarlet")} depth={16} background="dark">
        <Status />
      </ThemeProvider>,
    );
    expect(lastFrame()).toBe("warning=yellow/yellow error=redBright/redBright success=green/green");
  });

  it("an error line keeps a coloured marker when its text is plain", () => {
    const lines = entryLines({ kind: "notice", id: "n", text: "boom", tone: "error" }, 40, false);
    expect(plain(lines[0])).toBe("✗ boom");
    expect(lines[0][0]).toMatchObject({ role: "error", bold: true, marker: true });
    const colors = themeColors(theme("scarlet"), 16, "dark", true);
    expect(segColor(lines[0][0], colors)).toEqual({ color: "redBright" });
    expect(segColor(lines[0][1], colors)).toEqual({ color: undefined });
  });

  it("statusLook: plain only when assumed and not chosen; the tip once, in conhost", () => {
    expect(statusLook({ detected: false, explicitTheme: false, conhost: true, tipShown: false })).toEqual({ plainStatus: true, tip: LIGHT_CONSOLE_TIP });
    expect(statusLook({ detected: false, explicitTheme: false, conhost: true, tipShown: true })).toEqual({ plainStatus: true });
    expect(statusLook({ detected: false, explicitTheme: false, conhost: false, tipShown: false })).toEqual({ plainStatus: true });
    expect(statusLook({ detected: true, explicitTheme: false, conhost: false, tipShown: false })).toEqual({ plainStatus: false });
    expect(statusLook({ detected: false, explicitTheme: true, conhost: true, tipShown: false })).toEqual({ plainStatus: false });
    expect(LIGHT_CONSOLE_TIP).toBe('Light console? Set "theme": "paper" (or run /theme).');
  });

  it("isExplicitTheme: a named theme in any file; auto and unset don't count", () => {
    expect(isExplicitTheme([undefined, "scarlet"])).toBe(true);
    expect(isExplicitTheme([undefined, "auto", " "])).toBe(false);
    expect(isExplicitTheme([])).toBe(false);
  });
});
