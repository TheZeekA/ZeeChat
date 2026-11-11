import { describe, expect, it } from "vitest";
import { mergeSettings } from "./merge";

describe("mergeSettings", () => {
  it("objects deep-merge: global tui.mouse + project tui.scroll_speed → both", () => {
    expect(mergeSettings([{ tui: { mouse: true } }, { tui: { scroll_speed: 5 } }]).tui).toEqual({ mouse: true, scroll_speed: 5 });
  });

  it("a project instructions array replaces the global one", () => {
    expect(mergeSettings([{ instructions: ["A.md", "B.md"] }, { instructions: ["C.md"] }]).instructions).toEqual(["C.md"]);
  });

  it("the flag model beats the project model", () => {
    expect(mergeSettings([{ model: "g/m" }, { model: "p/m" }, { model: "flag/m" }]).model).toBe("flag/m");
  });

  it("records of named entries merge per entry", () => {
    const merged = mergeSettings([
      { providers: { A: { kind: "openai", models: ["x"], base_url: "https://a" } } },
      { providers: { A: { kind: "openai", models: ["y"] }, B: { kind: "ollama", models: [] } } },
    ]);
    expect(merged.providers).toEqual({
      A: { kind: "openai", models: ["y"], base_url: "https://a" },
      B: { kind: "ollama", models: [] },
    });
  });

  it("permissions are not merged (kept per source)", () => {
    const merged = mergeSettings([{ permissions: { shell: { "npm test*": "allow" } } }, { theme: "ember" }]);
    expect(merged.permissions).toBeUndefined();
    expect(merged.theme).toBe("ember");
  });

  it("does not modify its inputs", () => {
    const a = { tui: { mouse: true } };
    const b = { tui: { mouse: false } };
    mergeSettings([a, b]);
    expect(a).toEqual({ tui: { mouse: true } });
  });
});
