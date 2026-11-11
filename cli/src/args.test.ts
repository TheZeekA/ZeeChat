import { describe, expect, it } from "vitest";
import { parseArgs, USAGE } from "./args";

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

  it("takes --continue / -c and --session <id>", () => {
    expect(parseArgs(["-c"])).toEqual({ kind: "run", continue: true });
    expect(parseArgs(["--continue"])).toEqual({ kind: "run", continue: true });
    expect(parseArgs(["--session", "abc123"])).toEqual({ kind: "run", session: "abc123" });
    expect(parseArgs(["--session=abc123", "--model", "a/b"])).toEqual({ kind: "run", session: "abc123", model: "a/b" });
    expect(parseArgs(["--session"])).toMatchObject({ kind: "error" });
    expect(USAGE).toContain("--continue");
    expect(USAGE).toContain("--session");
  });

  it("rejects --continue together with --session", () => {
    expect(parseArgs(["-c", "--session", "abc123"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["--session", "abc123", "--continue"])).toMatchObject({ kind: "error" });
  });

  it("prints the version for --version and -v", () => {
    expect(parseArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("takes the hidden --check-settings dev flag (not in the help)", () => {
    expect(parseArgs(["--check-settings"])).toEqual({ kind: "check-settings" });
    expect(USAGE).not.toContain("check-settings");
  });

  it("opens the user guide for --guide (listed in the help)", () => {
    expect(parseArgs(["--guide"])).toEqual({ kind: "guide" });
    expect(USAGE).toContain("--guide");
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

  it("takes --theme <name> and --config <path>", () => {
    expect(parseArgs(["--theme", "ocean"])).toEqual({ kind: "run", theme: "ocean" });
    expect(parseArgs(["--theme=paper", "--config", "C:\\x\\s.json", "--model", "a/b"])).toEqual({ kind: "run", theme: "paper", config: "C:\\x\\s.json", model: "a/b" });
    expect(parseArgs(["--theme"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["--config", "--theme"])).toMatchObject({ kind: "error" });
    expect(USAGE).toContain("--theme <name>");
    expect(USAGE).toContain("--config <path>");
  });

  it("config init, config init --project, config path", () => {
    expect(parseArgs(["config", "init"])).toEqual({ kind: "config-init", project: false });
    expect(parseArgs(["config", "init", "--project"])).toEqual({ kind: "config-init", project: true });
    expect(parseArgs(["config", "path"])).toEqual({ kind: "config-path" });
    expect(parseArgs(["config", "path", "--config", "x.json"])).toEqual({ kind: "config-path", config: "x.json" });
    expect(parseArgs(["config"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["config", "nope"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["config", "init", "--force"])).toMatchObject({ kind: "error" });
    expect(parseArgs(["config", "path", "--project"])).toMatchObject({ kind: "error" });
    expect(USAGE).toContain("zeechat config init [--project]");
    expect(USAGE).toContain("zeechat config path");
  });

  it("rejects a stray argument", () => {
    expect(parseArgs(["hello"])).toMatchObject({ kind: "error" });
  });
});
