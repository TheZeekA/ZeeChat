import { describe, expect, it } from "vitest";
import { fuzzyScore, rankPaths } from "./fuzzy";

describe("fuzzyScore", () => {
  it("matches subsequences, case-insensitively, and nothing else", () => {
    expect(fuzzyScore("sat", "src/app.ts")).toBeDefined();
    expect(fuzzyScore("APP", "src/app.ts")).toBeDefined();
    expect(fuzzyScore("xyz", "src/app.ts")).toBeUndefined();
    expect(fuzzyScore("", "anything")).toBe(0);
    // Preferring a later segment start never loses a match.
    expect(fuzzyScore("ab", "xab/a")).toBeDefined();
  });

  it("fuzzy ranks segment starts first", () => {
    const s = (q: string, c: string) => fuzzyScore(q, c) ?? -Infinity;
    // "ap" starting a path segment beats "ap" inside a word.
    expect(s("ap", "src/app.ts")).toBeGreaterThan(s("ap", "src/map.ts"));
    // A consecutive run beats scattered letters.
    expect(s("app", "lib/app.ts")).toBeGreaterThan(s("app", "lib/axpxp.ts"));
    expect(rankPaths("ap", ["src/map.ts", "src/app.ts", "zzz.ts"])).toEqual(["src/app.ts", "src/map.ts"]);
    // Ties keep the given order (newest first from fs_glob).
    expect(rankPaths("", ["b.ts", "a.ts"])).toEqual(["b.ts", "a.ts"]);
  });
});
