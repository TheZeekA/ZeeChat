import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { ThemeProvider } from "../theme/context";
import { BUILTIN_THEMES } from "../theme/builtin";
import { Header, agentRole, headerLine, middleTruncate } from "./Header";
import { plain, textWidth } from "./lines";
import { GLYPHS } from "./theme";

const FOLDER = "G:\\projects\\customers\\acme\\services\\shop-api";

describe("Header", () => {
  it("says the model is a fallback when the settings file could not be read", () => {
    const base = { width: 120, folder: FOLDER, model: "mock-gpt-vision", agent: "build" };
    expect(plain(headerLine(base, GLYPHS.fancy))).toMatch(/build · mock-gpt-vision$/);
    const row = plain(headerLine({ ...base, fallback: true }, GLYPHS.fancy));
    expect(row.endsWith("build · mock-gpt-vision (fallback: settings error)")).toBe(true);
    expect(textWidth(row)).toBeLessThanOrEqual(120);
  });

  it("header fits 60, 80, 200 columns without wrapping", () => {
    for (const width of [60, 80, 200]) {
      const props = { width, folder: FOLDER, model: "claude-opus-5-5", agent: "build", git: { branch: "main", dirty: false } };
      const row = plain(headerLine(props, GLYPHS.fancy));
      expect(textWidth(row)).toBeLessThanOrEqual(width);
      expect(row).toMatch(/^◆ ZeeChat {2,}G:\\/);
      expect(row).toContain("main ✓");
      expect(row).toMatch(/build · claude-opus-5-5$/);
      // ink-testing-library's screen is 100 columns: render the ones that fit it.
      if (width <= 100) {
        const rows = (render(<Header {...props} />).lastFrame() ?? "").split("\n");
        expect(rows).toEqual([row]);
      }
    }
    const wide = plain(headerLine({ width: 200, folder: FOLDER, model: "m", agent: "build", git: { branch: "main", dirty: true } }, GLYPHS.fancy));
    expect(wide).toContain(FOLDER);
    expect(wide).toContain("·  main ●");
    expect(textWidth(wide)).toBe(200);
  });

  it("middle-truncates the folder and keeps wide text inside the width", () => {
    expect(middleTruncate("G:\\projects\\shop-api", 12, "…")).toBe("G:\\pr…op-api");
    expect(textWidth(middleTruncate("項目項目項目項目項目", 7, "…"))).toBeLessThanOrEqual(7);
    for (const width of [20, 40, 60]) {
      const line = headerLine({ width, folder: "C:\\プロジェクト\\とても長いフォルダ名\\ショップ", model: "モデル-名前-とても長い-model-id", agent: "build", git: { branch: "機能/ブランチ😀", dirty: true } }, GLYPHS.fancy);
      expect(textWidth(plain(line))).toBeLessThanOrEqual(width);
    }
  });

  it("an untrusted folder's branch shows without a clean/dirty mark", () => {
    const line = plain(headerLine({ width: 80, folder: "C:\\p", model: "m1", agent: "build", git: { branch: "main" } }, GLYPHS.fancy));
    expect(line).toMatch(/C:\\p {2}· {2}main {2,}build · m1$/);
    expect(line).not.toMatch(/[✓●]/);
  });

  it("not a repo → no git segment; control characters cleaned", () => {
    const line = plain(headerLine({ width: 80, folder: "C:\\p", model: "m\x1b[31m1", agent: "build" }, GLYPHS.fancy));
    expect(line).not.toContain("·  ");
    expect(line).not.toMatch(/[✓●]/);
    expect(line).not.toContain("\x1b");
  });

  it("ascii glyphs and the accent on the brand word only", () => {
    const scarlet = BUILTIN_THEMES.find((t) => t.name === "scarlet")!;
    const frame =
      render(
        <ThemeProvider theme={scarlet} depth={16} background="dark" ascii>
          <Header width={80} folder="C:\p" model="m1" agent="build" git={{ branch: "dev", dirty: true }} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(frame).toMatch(/^\* ZeeChat {2,}C:\\p {2}· {2}dev \*/);
    const line = headerLine({ width: 80, folder: "C:\\p", model: "m1", agent: "build" }, GLYPHS.fancy);
    expect(line.filter((s) => s.role === "accent").map((s) => s.text)).toEqual(["◆ ZeeChat"]);
  });
});

describe("agent colour", () => {
  it("build and plan have their own roles, custom agents the accent", () => {
    expect([agentRole("build"), agentRole("plan"), agentRole("reviewer")]).toEqual(["agent_build", "agent_plan", "accent"]);
    const seg = (agent: string) => headerLine({ width: 80, folder: "C:\p", model: "m1", agent }, GLYPHS.fancy).find((s) => s.text === agent);
    expect(seg("plan")?.role).toBe("agent_plan");
    expect(seg("reviewer")?.role).toBe("accent");
    expect(plain(headerLine({ width: 80, folder: "C:\p", model: "m1", agent: "plan" }, GLYPHS.fancy))).toMatch(/plan · m1$/);
  });
});

describe("auto-approve mark", () => {
  it("shows `auto` in the warning colour next to the agent", () => {
    const line = headerLine({ width: 80, folder: "C:\\p", model: "m1", agent: "build", auto: true }, GLYPHS.fancy);
    expect(plain(line)).toMatch(/auto build · m1$/);
    expect(line.find((s) => s.text === "auto")?.role).toBe("warning");
    expect(plain(headerLine({ width: 80, folder: "C:\\p", model: "m1", agent: "build" }, GLYPHS.fancy))).not.toContain("auto");
  });

  it("keeps the mark when the model is cut", () => {
    const line = headerLine({ width: 40, folder: "C:\\p", model: "a-very-long-model-name-indeed-yes", agent: "build", auto: true }, GLYPHS.fancy);
    expect(plain(line)).toContain("auto");
    expect(line.find((s) => s.text === "auto")?.role).toBe("warning");
    expect(textWidth(plain(line))).toBeLessThanOrEqual(40);
  });

  it("keeps the mark when the screen is too narrow for both sides", () => {
    for (const width of [12, 20, 26]) {
      const line = headerLine({ width, folder: FOLDER, model: "claude-opus-5-5", agent: "build", git: { branch: "main", dirty: true }, auto: true }, GLYPHS.fancy);
      expect(plain(line)).toMatch(/ auto$/);
      expect(line.find((s) => s.text === "auto")?.role).toBe("warning");
      expect(textWidth(plain(line))).toBeLessThanOrEqual(width);
    }
  });
});
