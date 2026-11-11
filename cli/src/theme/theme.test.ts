import { describe, expect, it } from "vitest";
import { autoTheme, BUILTIN_THEMES } from "./builtin";
import { ansiName, contrast, detectColorDepth, inkColor, isColorValue, toDepth } from "./color";
import { pickTheme } from "./context";
import { ROLES, roleColor, TEXT_ROLES, type Background } from "./roles";

// The consoles' real backgrounds: Campbell black (conhost's and Windows Terminal's dark background)
// and Campbell bright white (a light console scheme's background), not pure #000/#FFF.
const BG: Record<Background, string> = { dark: "#0C0C0C", light: "#F2F2F2" };

describe("built-in themes", () => {
  it("are the spec's eight, scarlet first, each setting every role with valid values", () => {
    expect(BUILTIN_THEMES.map((t) => t.name)).toEqual(["scarlet", "ember", "ocean", "forest", "graphite", "paper", "high-contrast", "terminal"]);
    for (const t of BUILTIN_THEMES) {
      expect(Object.keys(t.roles).sort()).toEqual([...ROLES].sort());
      for (const v of Object.values(t.roles)) {
        if (typeof v === "string") expect(isColorValue(v)).toBe(true);
        else expect(isColorValue(v.dark) && isColorValue(v.light)).toBe(true);
      }
    }
    expect(BUILTIN_THEMES[0].roles.accent).toBe("#FF1744");
    expect(BUILTIN_THEMES[0].roles.text).toBe("none");
    expect(BUILTIN_THEMES[0].roles.assistant).toBe("none");
  });

  it("built-in themes are readable in 16 colours on black and white", () => {
    const failures: string[] = [];
    for (const t of BUILTIN_THEMES) {
      for (const bg of ["dark", "light"] as const) {
        for (const role of TEXT_ROLES) {
          const c = roleColor(t, role, bg);
          if (c === undefined) continue; // "none": the terminal's own colour
          const mapped = toDepth(c, 16);
          const ratio = contrast(mapped, BG[bg]);
          if (ratio < 4.5) failures.push(`${t.name}.${role} (${bg}): ${c} → ${mapped} = ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("rules, accents and code colours never vanish into the console background in 16 colours", () => {
    // Background roles (diff_*_bg, selection) may map to the background; nothing drawn as text or a line may.
    const drawn = ROLES.filter((r) => !r.endsWith("_bg") && r !== "selection");
    const backgroundName: Record<Background, string> = { dark: "black", light: "brightWhite" };
    const failures: string[] = [];
    for (const t of BUILTIN_THEMES) {
      for (const bg of ["dark", "light"] as const) {
        for (const role of drawn) {
          const c = roleColor(t, role, bg);
          if (c === undefined) continue;
          if (ansiName(toDepth(c, 16)) === backgroundName[bg]) failures.push(`${t.name}.${role} (${bg}): ${c} → ${toDepth(c, 16)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("are readable in full colour too", () => {
    const failures: string[] = [];
    for (const t of BUILTIN_THEMES) {
      for (const bg of ["dark", "light"] as const) {
        for (const role of TEXT_ROLES) {
          const c = roleColor(t, role, bg);
          if (c === undefined) continue;
          const ratio = contrast(c, BG[bg]);
          if (ratio < 4.5) failures.push(`${t.name}.${role} (${bg}): ${c} = ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("terminal uses ANSI names only", () => {
    const t = BUILTIN_THEMES.find((x) => x.name === "terminal")!;
    for (const v of Object.values(t.roles)) {
      for (const c of typeof v === "string" ? [v] : [v.dark, v.light]) expect(c === "none" || ansiName(c) !== undefined).toBe(true);
    }
  });
});

describe("colour depth", () => {
  it("toDepth maps #FF1744 to red/brightRed", () => {
    expect(["red", "brightRed"]).toContain(toDepth("#FF1744", 16));
    expect(toDepth("#FF1744", "16m")).toBe("#FF1744");
    expect(toDepth("#FF1744", 256)).toMatch(/^ansi256\(\d+\)$/);
  });

  it("names stay names at every depth and become chalk names for Ink", () => {
    expect(toDepth("green", 16)).toBe("green");
    expect(toDepth("gray", "16m")).toBe("brightBlack");
    expect(inkColor("brightRed")).toBe("redBright");
    expect(inkColor("brightBlack")).toBe("gray");
    expect(inkColor("cyan")).toBe("cyan");
    expect(inkColor("#123456")).toBe("#123456");
  });

  it("toDepth 256 picks the cube and the gray ramp", () => {
    expect(toDepth("#FF0000", 256)).toBe("ansi256(196)");
    expect(toDepth("#808080", 256)).toBe("ansi256(244)");
  });

  it("detectColorDepth: truecolor or Windows Terminal → 16m, conhost → 16, else 256", () => {
    expect(detectColorDepth({ COLORTERM: "truecolor" }, true)).toBe("16m");
    expect(detectColorDepth({ COLORTERM: "24bit" }, false)).toBe("16m");
    expect(detectColorDepth({ WT_SESSION: "x" }, false)).toBe("16m");
    expect(detectColorDepth({}, true)).toBe(16);
    expect(detectColorDepth({}, false)).toBe(256);
  });

  it("contrast is the WCAG ratio", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrast("#FFFFFF", "#FFFFFF")).toBeCloseTo(1, 5);
    expect(contrast("#767676", "#FFFFFF")).toBeCloseTo(4.54, 2);
  });
});

describe("pickTheme", () => {
  const themes = [...BUILTIN_THEMES];
  it("auto picks paper on light", () => {
    expect(pickTheme("auto", themes, "light").theme.name).toBe("paper");
    expect(pickTheme("auto", themes, "dark").theme.name).toBe("scarlet");
    expect(autoTheme("light").name).toBe("paper");
  });

  it("a named theme, case-insensitively; an unknown one falls back to scarlet with a warning", () => {
    expect(pickTheme("Ocean", themes, "dark")).toEqual({ theme: themes[2] });
    const r = pickTheme("nope", themes, "dark");
    expect(r.theme.name).toBe("scarlet");
    expect(r.warning).toMatch(/nope/);
    expect(pickTheme(undefined, themes, "dark").theme.name).toBe("scarlet");
  });
});
