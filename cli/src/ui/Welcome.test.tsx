import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { ThemeProvider } from "../theme/context";
import { BUILTIN_THEMES } from "../theme/builtin";
import { plain, textWidth } from "./lines";
import { GLYPHS } from "./theme";
import { Welcome, welcomeLines } from "./Welcome";

const NONE = { instructions: [], mcp: [], providers: 0 };
const TIPS = ["/ commands", "@ files", "Shift+Tab plan mode", "/theme looks", "/guide user guide", "Ctrl+C twice to quit"];

describe("Welcome", () => {
  it("welcome shows logo ≥ 60 cols and plain name below", () => {
    const wide = welcomeLines({ width: 60, model: "claude-opus-5-5", folder: "G:\\projects\\shop-api", extras: NONE }, GLYPHS.fancy).map(plain);
    const logo = wide.filter((l) => l.includes("█"));
    expect(logo.length).toBeGreaterThan(0);
    expect(logo.length).toBeLessThanOrEqual(6);
    for (const l of wide) expect(textWidth(l)).toBeLessThanOrEqual(60);
    const narrow = welcomeLines({ width: 59, model: "m", folder: "C:\\p", extras: NONE }, GLYPHS.fancy).map(plain);
    expect(narrow.some((l) => l.includes("█"))).toBe(false);
    expect(narrow.some((l) => l.includes("ZeeChat"))).toBe(true);
    for (const l of narrow) expect(textWidth(l)).toBeLessThanOrEqual(59);
    // ASCII consoles draw the logo with plain characters.
    const ascii = welcomeLines({ width: 80, model: "m", folder: "C:\\p", extras: NONE }, GLYPHS.ascii).map(plain);
    expect(ascii.some((l) => l.includes("#"))).toBe(true);
    for (const l of ascii) expect(l).not.toMatch(/[█◆]/);
  });

  it("shows the folder, the model and exactly the six tips", () => {
    const frame = render(<Welcome width={80} model="claude-opus-5-5" folder="G:\projects\shop-api" extras={NONE} />).lastFrame() ?? "";
    expect(frame).toContain("G:\\projects\\shop-api");
    expect(frame).toContain("claude-opus-5-5");
    for (const t of TIPS) expect(frame).toContain(t);
    expect(frame).not.toContain("Ctrl+R");
    // At 80 columns the six tips take two rows and nothing overflows.
    const at80 = welcomeLines({ width: 80, model: "m", folder: "C:\\p", extras: NONE }, GLYPHS.fancy).map(plain);
    for (const l of at80) expect(textWidth(l)).toBeLessThanOrEqual(80);
    expect(at80.filter((l) => TIPS.some((t) => l.includes(t))).length).toBe(2);
    // Narrow: tips go one per line rather than overflowing.
    const narrow = welcomeLines({ width: 30, model: "m", folder: "C:\\p", extras: NONE }, GLYPHS.fancy).map(plain);
    for (const t of TIPS) expect(narrow.some((l) => l.includes(t))).toBe(true);
    for (const l of narrow) expect(textWidth(l)).toBeLessThanOrEqual(30);
  });

  it("welcome lists instruction files and MCP servers", () => {
    const lines = welcomeLines(
      { width: 80, model: "m", folder: "C:\\p", extras: { instructions: ["AGENTS.md", "docs\\ZEECHAT.md"], mcp: ["github", "files\x1b[2J"], providers: 2 } },
      GLYPHS.fancy,
    ).map(plain);
    expect(lines.find((l) => l.includes("AGENTS.md"))).toContain("docs\\ZEECHAT.md");
    const mcp = lines.find((l) => l.includes("github"));
    expect(mcp).toContain("files");
    expect(mcp).not.toContain("\x1b");
    expect(lines.some((l) => /2 providers from settings/.test(l))).toBe(true);
    const bare = welcomeLines({ width: 80, model: "m", folder: "C:\\p", extras: NONE }, GLYPHS.fancy).map(plain);
    expect(bare.some((l) => /Instructions|MCP|providers from/.test(l))).toBe(false);
  });

  it("renders in a theme", () => {
    const scarlet = BUILTIN_THEMES.find((t) => t.name === "scarlet")!;
    const frame =
      render(
        <ThemeProvider theme={scarlet} depth={16} background="light" ascii>
          <Welcome width={50} model="m" folder="C:\p" extras={NONE} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(frame).toContain("ZeeChat");
  });
});

describe("welcome tips", () => {
  it("mentions Shift+Tab plan mode", () => {
    const lines = welcomeLines({ width: 100, model: "m", folder: "C:\p", extras: NONE }, GLYPHS.fancy).map(plain);
    expect(lines.join("\n")).toContain("Shift+Tab plan mode");
  });
});

describe("welcome agent key", () => {
  it("shows the bound agent_cycle key", () => {
    const lines = welcomeLines({ width: 100, model: "m", folder: "C:\p", extras: NONE, agentKey: "Ctrl+Y" }, GLYPHS.fancy).map(plain).join("\n");
    expect(lines).toContain("Ctrl+Y plan mode");
    expect(lines).not.toContain("Shift+Tab");
  });
});
