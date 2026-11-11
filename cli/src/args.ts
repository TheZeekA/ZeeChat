// The command line: `zeechat`, `zeechat --model <provider>/<model>`, `zeechat --version`, `zeechat --help`.

// Hidden (not in USAGE): `--check-settings` loads the settings files, prints their warnings and the
// folder's trust status, and exits, without needing an interactive terminal (a build check).

export type Args =
  | { kind: "run"; model?: string }
  | { kind: "version" }
  | { kind: "help" }
  | { kind: "check-settings" }
  | { kind: "error"; message: string };

export const USAGE = [
  "Usage: zeechat [options]",
  "",
  "Runs the ZeeChat coding agent in the current folder.",
  "",
  "Options:",
  "  --model <provider>/<model>   use this model (default: the one used last)",
  "  -v, --version                print the version",
  "  -h, --help                   print this help",
  "",
].join("\n");

export function parseArgs(argv: string[]): Args {
  let model: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--version" || a === "-v") return { kind: "version" };
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--check-settings") return { kind: "check-settings" };
    if (a === "--model" || a.startsWith("--model=")) {
      const value = a === "--model" ? argv[++i] : a.slice("--model=".length);
      if (value === undefined || value.trim() === "" || value.startsWith("-")) {
        return { kind: "error", message: "--model needs a value like <provider>/<model>" };
      }
      model = value.trim();
      continue;
    }
    if (a.startsWith("-")) return { kind: "error", message: `Unknown option: ${a}` };
    return { kind: "error", message: `Unexpected argument: ${a}` };
  }
  return model === undefined ? { kind: "run" } : { kind: "run", model };
}
