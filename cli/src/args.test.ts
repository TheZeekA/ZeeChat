import { describe, expect, it } from "vitest";
import { parseArgs } from "./args";

describe("parseArgs", () => {
  it("runs with no arguments", () => {
    expect(parseArgs([])).toEqual({ kind: "run" });
  });

  it("takes --model <provider>/<model>", () => {
    expect(parseArgs(["--model", "a/b"])).toEqual({ kind: "run", model: "a/b" });
    expect(parseArgs(["--model=ollama/qwen3:8b"])).toEqual({ kind: "run", model: "ollama/qwen3:8b" });
  });

  it("rejects --model without a value", () => {
    expect(parseArgs(["--model"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["--model", "--help"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["--model", ""])).toMatchObject({ kind: "error" });
  });

  it("prints the version for --version and -v", () => {
    expect(parseArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("prints help for --help and -h", () => {
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["-h"])).toEqual({ kind: "help" });
  });

  it("rejects an unknown flag, naming it", () => {
    const r = parseArgs(["--frobnicate"]);
    expect(r.kind).toBe("error");
    expect(r.kind === "error" && r.message).toContain("--frobnicate");
  });

  it("rejects a stray argument", () => {
    expect(parseArgs(["hello"])).toMatchObject({ kind: "error" });
  });
});
