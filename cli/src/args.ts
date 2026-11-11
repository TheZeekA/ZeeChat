// The command line: `zeechat [--model <provider>/<model>] [--theme <name>] [--config <path>]`,
// `zeechat config init [--project]`, `zeechat config path`, `zeechat --guide`, `zeechat --version`,
// `zeechat --help`.

// Hidden (not in USAGE): `--check-settings` loads the settings files, prints their warnings and the
// folder's trust status, and exits, without needing an interactive terminal (a build check).

export type Args =
  | { kind: "run"; model?: string; theme?: string; config?: string; continue?: true; session?: string }
  | { kind: "version" }
  | { kind: "help" }
  | { kind: "guide" }
  | { kind: "check-settings" }
  | { kind: "config-init"; project: boolean }
  | { kind: "config-path"; config?: string }
  | { kind: "error"; message: string };

export const USAGE = [
  "Usage: zeechat [options]",
  "       zeechat config init [--project]",
  "       zeechat config path [--config <path>]",
  "",
  "Runs the ZeeChat coding agent in the current folder.",
  "",
  "Options:",
  "  --model <provider>/<model>   use this model (default: the one used last)",
  "  --theme <name>               use this theme (scarlet, paper, ...) for this run",
  "  --config <path>              use this settings file instead of the project's",
  "  -c, --continue               carry on the last session in this folder",
  "  --session <id>               carry on this session (the start of its id is enough)",
  "  --guide                      open the user guide in your browser",
  "  -v, --version                print the version",
  "  -h, --help                   print this help",
  "",
  "Settings:",
  "  zeechat config init          write a commented starter settings file (yours, for every folder)",
  "  zeechat config init --project   write one for this folder: ./zeechat-terminal-settings.json",
  "  zeechat config path          print the settings files in effect here",
  "",
].join("\n");

const VALUE_HINT: Record<string, string> = {
  model: "a value like <provider>/<model>",
  theme: "a theme name",
  config: "a settings file path",
  session: "a session id (see /sessions)",
};

/** `--name value` or `--name=value` at argv[i]: the value and the next index, or an error. */
function flagValue(argv: string[], i: number, name: string): { value: string; next: number } | { error: string } | undefined {
  const a = argv[i];
  if (a !== `--${name}` && !a.startsWith(`--${name}=`)) return undefined;
  const value = a === `--${name}` ? argv[i + 1] : a.slice(name.length + 3);
  if (value === undefined || value.trim() === "" || value.startsWith("-")) return { error: `--${name} needs ${VALUE_HINT[name]}` };
  return { value: value.trim(), next: a === `--${name}` ? i + 1 : i };
}

function parseConfig(argv: string[]): Args {
  const sub = argv[0];
  if (sub === "init") {
    const rest = argv.slice(1);
    if (rest.length === 0) return { kind: "config-init", project: false };
    if (rest.length === 1 && rest[0] === "--project") return { kind: "config-init", project: true };
    return { kind: "error", message: `zeechat config init takes only --project, not ${rest.find((r) => r !== "--project") ?? rest[1]}` };
  }
  if (sub === "path") {
    let config: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const f = flagValue(argv, i, "config");
      if (!f) return { kind: "error", message: `zeechat config path takes only --config <path>, not ${argv[i]}` };
      if ("error" in f) return { kind: "error", message: f.error };
      config = f.value;
      i = f.next;
    }
    return config === undefined ? { kind: "config-path" } : { kind: "config-path", config };
  }
  return { kind: "error", message: sub === undefined ? "zeechat config needs init or path" : `zeechat config: unknown command ${sub} (use init or path)` };
}

export function parseArgs(argv: string[]): Args {
  if (argv[0] === "config") return parseConfig(argv.slice(1));
  const run: { model?: string; theme?: string; config?: string; continue?: true; session?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--version" || a === "-v") return { kind: "version" };
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--guide") return { kind: "guide" };
    if (a === "--check-settings") return { kind: "check-settings" };
    if (a === "--continue" || a === "-c") {
      run.continue = true;
      continue;
    }
    let matched = false;
    for (const name of ["model", "theme", "config", "session"] as const) {
      const f = flagValue(argv, i, name);
      if (!f) continue;
      if ("error" in f) return { kind: "error", message: f.error };
      run[name] = f.value;
      i = f.next;
      matched = true;
      break;
    }
    if (matched) continue;
    if (a.startsWith("-")) return { kind: "error", message: `Unknown option: ${a}` };
    return { kind: "error", message: `Unexpected argument: ${a}` };
  }
  if (run.continue && run.session !== undefined) return { kind: "error", message: "Use either --continue or --session <id>, not both." };
  return { kind: "run", ...run };
}
