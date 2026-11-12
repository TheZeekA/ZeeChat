// Installing an MCP Registry server into the user's own settings file (spec calls 6, 10, 14, 16).
//
// Installable: the first npm package with a stdio transport, else the first PyPI one (others are
// shown with the reason). The package is pinned to its registry version: `npx -y <pkg>@<version>`
// or `uvx <pkg>==<version>`, the program written by full path (found with `findProgram`).
// Arguments and environment variables the registry lists are either fixed (its `value`) or asked
// for in the install form (required ones must be filled; choices offered; defaults filled in).
// Secrets (`isSecret` variables) are typed in a masked input, stored in Credential Manager as
// `zeechat-cli-mcp:<server>:<VAR>`, and written as `{secret:VAR}`; a secret command-line
// argument makes the entry not installable (secrets never go on a command line).
//
// Everything that becomes part of the command is checked: no `"`, `%`, `!` or control characters
// (the host starts `.cmd` shims through cmd.exe), and no `{env:` / `{file:` / `{secret:` text,
// which the settings loader would substitute. Env names must be `[A-Za-z_][A-Za-z0-9_]*`.
//
// A variable the user types whose name sounds secret (key, token, password, auth, …) is treated as
// a secret too, even when the registry doesn't mark it.
//
// Install order: the name checked against the user's file (an existing server's credentials are
// never touched) → secrets stored (if one fails, nothing is written and the ones stored are
// deleted) → `mcp.servers.<name>` written → the server started. A failed start keeps the entry.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpStatus } from "./control";
import { cleanText, compareVersions, type RegistryClient, type RegistryEntry, type RegistryInput, type RegistryPackage } from "./registry";
import { MAX_SECRET_CHARS, TOO_LONG } from "./secrets";
import { secretSoundingName } from "../settings/load";
import { SECRET_VAR } from "../settings/substitute";
import { readUserSetting } from "../settings/writeSettings";
import { findProgram, system32 } from "../tools/programs";

export type Runner = "npx" | "uvx";
export const RUNNER_SOURCE: Record<Runner, "npm" | "PyPI"> = { npx: "npm", uvx: "PyPI" };
export const WINGET: Record<Runner, { label: string; command: string }> = {
  npx: { label: "Node.js", command: "winget install OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements" },
  uvx: { label: "uv", command: "winget install astral-sh.uv --source winget --accept-source-agreements --accept-package-agreements" },
};

/** The warning shown before every MCP install (Global Constraints, exact text). */
export const installWarning = (source: "npm" | "PyPI") =>
  `Runs as a program on your PC with your permissions, downloaded from ${source} by its publisher. Not checked by ZeeChat. Only install servers you trust.`;

const MAX_FIELDS = 30;
const MAX_ARG = 1024;
const MAX_ENV_VALUE = 4096;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** An exact version (never a range or a tag). */
const VERSION = /^\d[0-9A-Za-z.+_-]{0,63}$/;
const FLAG = /^--?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PLACEHOLDER = /\{[^{}]*\}/;
const SUBSTITUTED = /\{(?:env|file|secret):/i;

/** Why a value can't be written as a command-line argument, or undefined when it can. */
export function argProblem(v: string): string | undefined {
  if (v.length > MAX_ARG) return `longer than ${MAX_ARG} characters`;
  if (/["%!]/.test(v)) return `contains " % or !`;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)) return "contains control characters";
  if (SUBSTITUTED.test(v)) return "contains {env:, {file: or {secret: text";
  return undefined;
}

/**
 * Env names that would change where npx/uvx download the package from, how the download is checked
 * (proxies, certificates) or what runs it, which would make the warning's "downloaded from
 * npm/PyPI" untrue: refused, whatever their case. The profile folders go too (npm and uv read their
 * config and cache from them).
 */
export const redirectsDownload = (name: string): boolean =>
  /^(?:npm_config_|uv_|pip_|python)/i.test(name) ||
  /^(?:node_options|node_path|path|pathext|comspec|systemroot|home|userprofile|appdata|localappdata|http_proxy|https_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|node_extra_ca_certs|node_tls_reject_unauthorized|requests_ca_bundle|curl_ca_bundle)$/i.test(name);

/** Why a value can't be written as an env value, or undefined when it can. */
export function envProblem(v: string): string | undefined {
  if (v.length > MAX_ENV_VALUE) return `longer than ${MAX_ENV_VALUE} characters`;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)) return "contains control characters";
  if (SUBSTITUTED.test(v)) return "contains {env:, {file: or {secret: text";
  return undefined;
}

export interface InstallField {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  secret: boolean;
  choices?: string[];
  default?: string;
}

type ArgPart = { fixed: string[] } | { flag?: string; field: string };
type EnvPart = { name: string; fixed: string } | { name: string; field: string; secret: boolean };

export interface InstallPlan {
  registryName: string;
  /** For the screen (cleaned). */
  title: string;
  version: string;
  runner: Runner;
  source: "npm" | "PyPI";
  identifier: string;
  /** `pkg@1.2.3` / `pkg==1.2.3`. */
  pinned: string;
  repository?: string;
  fields: InstallField[];
  args: ArgPart[];
  env: EnvPart[];
}

export type PlanResult = { ok: true; plan: InstallPlan } | { ok: false; reason: string };

const runnerFor = (p: RegistryPackage): Runner | undefined => (p.registryType === "npm" ? "npx" : p.registryType === "pypi" ? "uvx" : undefined);
const isStdio = (p: RegistryPackage) => p.transport === undefined || p.transport === "stdio";
const OFFICIAL_BASE: Record<Runner, string[]> = { npx: ["https://registry.npmjs.org"], uvx: ["https://pypi.org", "https://pypi.org/simple"] };

/** Fills `{var}` from the input's variables' fixed values or defaults; undefined when one is missing. */
function fillVariables(value: string, vars: Record<string, RegistryInput> | undefined): string | undefined {
  let ok = true;
  const out = value.replace(/\{([^{}]*)\}/g, (_m, name: string) => {
    const v = vars && Object.hasOwn(vars, name) ? vars[name] : undefined;
    const x = v?.value ?? v?.default;
    if (x === undefined || v?.isSecret) ok = false;
    return x ?? "";
  });
  return ok ? out : undefined;
}

/** What a registry entry would install, or why it can't be. */
export function planInstall(entry: RegistryEntry): PlanResult {
  const s = entry.server;
  const pkgs = s.packages;
  const pick = pkgs.find((p) => p.registryType === "npm" && isStdio(p)) ?? pkgs.find((p) => p.registryType === "pypi" && isStdio(p));
  if (!pick) {
    if (pkgs.length === 0) return { ok: false, reason: s.remotes > 0 ? "Online service: not supported yet." : "The registry lists no package to install." };
    const npmOrPypi = pkgs.find((p) => runnerFor(p));
    if (npmOrPypi) return { ok: false, reason: `Its ${npmOrPypi.registryType} package uses the ${cleanText(npmOrPypi.transport, 30)} transport; only stdio is supported.` };
    const kinds = [...new Set(pkgs.map((p) => cleanText(p.registryType, 20)))].join(", ");
    return { ok: false, reason: `Only ${kinds} packages: ZeeChat installs npm and PyPI packages.` };
  }
  const runner = runnerFor(pick)!;
  const source = RUNNER_SOURCE[runner];
  const no = (reason: string): PlanResult => ({ ok: false, reason });
  if (pick.registryBaseUrl !== undefined && !OFFICIAL_BASE[runner].includes(pick.registryBaseUrl.replace(/\/+$/, ""))) {
    return no(`Its package comes from another ${source} registry (${cleanText(pick.registryBaseUrl, 80)}).`);
  }
  if (!(runner === "npx" ? NPM_NAME : PYPI_NAME).test(pick.identifier) || pick.identifier.length > 214) {
    return no(`Its package name "${cleanText(pick.identifier, 80)}" isn't a valid ${source} name.`);
  }
  const version = pick.version ?? s.version;
  if (!version || !VERSION.test(version)) return no(`Its version "${cleanText(version ?? "", 40)}" isn't an exact version, so it can't be pinned.`);
  if (pick.tooMany) return no("It lists too many arguments or variables.");
  if (pick.runtimeArguments.length > 0) return no(`It needs extra ${runner} options, which ZeeChat doesn't set.`);

  const fields: InstallField[] = [];
  const args: ArgPart[] = [];
  const env: EnvPart[] = [];
  const field = (f: Omit<InstallField, "key">): string => {
    const key = `f${fields.length}`;
    const clean: InstallField = { key, label: cleanText(f.label, 60) || key, required: f.required, secret: f.secret };
    const d = cleanText(f.description, 300);
    if (d) clean.description = d;
    if (f.choices?.length) clean.choices = f.choices;
    if (f.default !== undefined) clean.default = f.default;
    fields.push(clean);
    return key;
  };

  for (const [i, a] of pick.packageArguments.entries()) {
    const label = a.type === "named" ? (a.name ?? `argument ${i + 1}`) : (a.valueHint ?? a.name ?? `argument ${i + 1}`);
    if (a.type !== "positional" && a.type !== "named") return no(`Argument ${cleanText(label, 40)} has an unknown type.`);
    if (a.isSecret) return no(`It needs a secret on the command line (${cleanText(label, 40)}); ZeeChat keeps secrets off command lines.`);
    const flag = a.type === "named" ? a.name : undefined;
    if (a.type === "named" && (!flag || !FLAG.test(flag))) return no(`Argument "${cleanText(flag ?? "", 40)}" isn't a valid option name.`);
    if ([a.value, a.default].some((x) => x !== undefined && SUBSTITUTED.test(x))) return no(`Argument ${cleanText(label, 40)} contains {env:, {file: or {secret: text.`);
    const fixed = a.value !== undefined ? (PLACEHOLDER.test(a.value) ? fillVariables(a.value, a.variables) : a.value) : undefined;
    if (fixed !== undefined) {
      const bad = argProblem(fixed);
      if (bad) return no(`Argument ${cleanText(label, 40)} ${bad}.`);
      args.push({ fixed: flag ? [flag, fixed] : [fixed] });
      continue;
    }
    if (a.default !== undefined && argProblem(a.default)) return no(`Argument ${cleanText(label, 40)}'s default ${argProblem(a.default)}.`);
    const key = field({ label, ...(a.description ? { description: a.description } : {}), required: !!a.isRequired, secret: false, ...(a.choices ? { choices: a.choices } : {}), ...(a.default !== undefined ? { default: a.default } : {}) });
    args.push(flag ? { flag, field: key } : { field: key });
  }

  const seen = new Set<string>();
  for (const v of pick.environmentVariables) {
    const name = v.name ?? "";
    if (!SECRET_VAR.test(name) || name.length > 100) return no(`Environment variable "${cleanText(name, 40)}" has an invalid name.`);
    if (seen.has(name.toLowerCase())) return no(`Environment variable ${name} is listed twice.`);
    seen.add(name.toLowerCase());
    if (redirectsDownload(name)) return no(`It sets ${name}, which changes where the package comes from or how its download is checked.`);
    if ([v.value, v.default].some((x) => x !== undefined && SUBSTITUTED.test(x))) return no(`${name} contains {env:, {file: or {secret: text.`);
    // A value the user types for a secret-sounding name (FOO_API_KEY, …) is a secret too, even when
    // the registry doesn't say so; a fixed value from the registry is public and stays as it is.
    const secret = !!v.isSecret || Object.values(v.variables ?? {}).some((x) => x.isSecret) || (v.value === undefined && secretSoundingName(name));
    const fixed = !secret && v.value !== undefined ? (PLACEHOLDER.test(v.value) ? fillVariables(v.value, v.variables) : v.value) : undefined;
    if (fixed !== undefined) {
      const bad = envProblem(fixed);
      if (bad) return no(`${name} ${bad}.`);
      env.push({ name, fixed });
      continue;
    }
    const def = secret ? undefined : v.default;
    if (def !== undefined && envProblem(def)) return no(`${name}'s default ${envProblem(def)}.`);
    const key = field({ label: name, ...(v.description ? { description: v.description } : {}), required: !!v.isRequired, secret, ...(v.choices && !secret ? { choices: v.choices } : {}), ...(def !== undefined ? { default: def } : {}) });
    env.push({ name, field: key, secret });
  }
  if (fields.length > MAX_FIELDS) return no("It asks for too many settings.");

  const repo = s.repository && /^https:\/\/[^\s]+$/i.test(s.repository) ? cleanText(s.repository, 200) : undefined;
  return {
    ok: true,
    plan: {
      registryName: s.name,
      title: cleanText(s.title || s.name, 80),
      version,
      runner,
      source,
      identifier: pick.identifier,
      pinned: runner === "npx" ? `${pick.identifier}@${version}` : `${pick.identifier}==${version}`,
      ...(repo ? { repository: repo } : {}),
      fields,
      args,
      env,
    },
  };
}

/** The command a plan writes for the program at `program` (npx/uvx by full path). */
export const pinnedCommand = (plan: Pick<InstallPlan, "runner" | "pinned">, program: string): string[] =>
  plan.runner === "npx" ? [program, "-y", plan.pinned] : [program, plan.pinned];

/**
 * What the warning shows before Install: the whole command (asked-for values as `<label>`,
 * optional ones in brackets) and every env variable with its fixed value, cleaned.
 */
export function installPreview(plan: InstallPlan): { command: string; env: string[] } {
  const label = new Map(plan.fields.map((f) => [f.key, f]));
  const parts = [plan.runner, ...(plan.runner === "npx" ? ["-y"] : []), plan.pinned];
  for (const a of plan.args) {
    if ("fixed" in a) parts.push(...a.fixed.map((x) => cleanText(x, 200)));
    else {
      const f = label.get(a.field)!;
      const text = `${a.flag ? `${a.flag} ` : ""}<${f.label}>`;
      parts.push(f.required ? text : `[${text}]`);
    }
  }
  const env = plan.env.map((e) =>
    "fixed" in e ? `${e.name}=${cleanText(e.fixed, 200)}` : `${e.name}=${e.secret ? "<secret, asked next>" : "<asked next>"}`,
  );
  return { command: parts.join(" "), env };
}

export interface BuiltServer {
  command: string[];
  env: Record<string, string>;
  secrets: { name: string; value: string }[];
}

/** The settings entry from the form's values, or the first problem (for the form). */
export function buildServer(plan: InstallPlan, values: Record<string, string>, program: string): BuiltServer | { error: string } {
  const byKey = new Map(plan.fields.map((f) => [f.key, f]));
  const valueOf = (key: string): { value?: string; error?: string } => {
    const f = byKey.get(key)!;
    const v = values[key] ?? "";
    if (v === "") return f.required ? { error: `${f.label} is required.` } : {};
    if (!f.secret && f.choices && !f.choices.includes(v)) return { error: `${f.label} must be one of: ${f.choices.map((c) => cleanText(c, 30)).join(", ")}.` };
    return { value: v };
  };
  const command = pinnedCommand(plan, program);
  for (const a of plan.args) {
    if ("fixed" in a) {
      command.push(...a.fixed);
      continue;
    }
    const r = valueOf(a.field);
    if (r.error) return { error: r.error };
    if (r.value === undefined) continue;
    const bad = argProblem(r.value);
    if (bad) return { error: `${byKey.get(a.field)!.label} ${bad}.` };
    command.push(...(a.flag ? [a.flag, r.value] : [r.value]));
  }
  const env: Record<string, string> = {};
  const secrets: { name: string; value: string }[] = [];
  for (const e of plan.env) {
    if ("fixed" in e) {
      env[e.name] = e.fixed;
      continue;
    }
    const r = valueOf(e.field);
    if (r.error) return { error: r.error };
    if (r.value === undefined) continue;
    if (e.secret) {
      if (r.value.length > MAX_SECRET_CHARS) return { error: `${e.name}: ${TOO_LONG}` };
      env[e.name] = `{secret:${e.name}}`;
      secrets.push({ name: e.name, value: r.value });
    } else {
      const bad = envProblem(r.value);
      if (bad) return { error: `${e.name} ${bad}.` };
      env[e.name] = r.value;
    }
  }
  return { command, env, secrets };
}

/**
 * The settings name for a registry name: the part after the last `/`, lower-cased, anything but
 * `[a-z0-9-]` as `-`, dashes collapsed and trimmed, at most 48 characters, never empty
 * (`server`); `-2`, `-3`… when `taken`.
 */
export function safeServerName(registryName: string, taken: (name: string) => boolean): string {
  const base =
    (registryName.split("/").pop() ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48)
      .replace(/-$/, "") || "server";
  if (!taken(base)) return base;
  for (let i = 2; i < 1000; i++) if (!taken(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now()}`;
}

// ---- prerequisites ----

export type PathReader = () => Promise<{ user?: string; machine?: string }>;

const PATH_MARK = "<<zeechat-path>>";
/**
 * Prints the user and machine Path as UTF-8 (reg.exe prints in the OEM code page, which mangles
 * non-ASCII folders). .NET reads them from the registry with `%VAR%` already expanded.
 */
const PATH_SCRIPT =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  "[Environment]::GetEnvironmentVariable('Path','User');" +
  `'${PATH_MARK}';` +
  "[Environment]::GetEnvironmentVariable('Path','Machine')";

/** The user and machine Path from PATH_SCRIPT's output. */
export function parsePathOutput(out: string): { user?: string; machine?: string } {
  const i = out.indexOf(PATH_MARK);
  if (i < 0) return {};
  const user = out.slice(0, i).trim();
  const machine = out.slice(i + PATH_MARK.length).trim();
  return { ...(user ? { user } : {}), ...(machine ? { machine } : {}) };
}

/** The user and machine PATH as stored in the registry (what a new terminal would get). */
export const readRegistryPath: PathReader = () =>
  new Promise((resolve) => {
    execFile(
      system32("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PATH_SCRIPT],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (err, stdout) => resolve(err ? {} : parsePathOutput(String(stdout))),
    );
  });

/** `%NAME%` in each PATH entry expanded from `env`; an entry with an unknown variable is dropped. */
function expandEntries(p: string, env: NodeJS.ProcessEnv): string {
  return p
    .split(";")
    .flatMap((d) => {
      let ok = true;
      const out = d.replace(/%([^%;]+)%/g, (_m, n: string) => {
        const k = Object.keys(env).find((x) => x.toLowerCase() === n.toLowerCase());
        const v = k ? env[k] : undefined;
        if (!v) ok = false;
        return v ?? "";
      });
      return ok && out.trim() ? [out] : [];
    })
    .join(";");
}

const pathKey = (d: string) => d.trim().replace(/[\\/]+$/, "").toLowerCase();

/**
 * `env` with the folders of the registry's machine + user PATH that the session's PATH lacks put
 * in front of it (the session's own entries, e.g. ones a launcher added, are kept). Unchanged when
 * nothing is new or the registry couldn't be read.
 */
export function withFreshPath(env: NodeJS.ProcessEnv, p: { user?: string; machine?: string }): NodeJS.ProcessEnv {
  const joined = expandEntries([p.machine, p.user].filter((x): x is string => !!x).join(";"), env);
  const current = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  const have = new Set(current.split(";").filter((d) => d.trim()).map(pathKey));
  const added: string[] = [];
  for (const d of joined.split(";")) {
    if (!d.trim() || have.has(pathKey(d))) continue;
    have.add(pathKey(d));
    added.push(d);
  }
  if (added.length === 0) return env;
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() !== "path") out[k] = v;
  out.PATH = [...added, ...(current ? [current] : [])].join(";");
  return out;
}

// ---- the installer ----

/** The part of McpControl installs and updates use. */
export interface McpWriter {
  list(): McpStatus[];
  add(name: string, server: { command: string[]; env?: Record<string, string> }): Promise<void>;
  start(name: string): Promise<McpStatus>;
  /** Names a new server can't take (set up already, or set by another settings file). */
  nameTaken?(name: string): boolean;
}

export interface InstallerDeps {
  /**
   * Gets the PATH after a winget install found the program (the session's PATH with the registry's
   * new folders in front): for servers started from now on (McpControl.setPath) and this session's
   * own lookups. Never written to settings.
   */
  onPath?(path: string): void;
  control: McpWriter;
  /**
   * The user's own settings file: an install whose name is already a server there is refused
   * before any secret is stored, so an existing credential is never overwritten or deleted.
   */
  userFile?: string;
  setSecret(server: string, name: string, value: string): Promise<void>;
  deleteSecret(server: string, name: string): Promise<void>;
  env?: NodeJS.ProcessEnv;
  readPath?: PathReader;
  /** The session's shell tool (with its approval prompt); its result text. */
  runShell?(command: string): Promise<string>;
  /** Remembers which registry server a settings server came from (for "Update to"). */
  remember?(server: string, registryName: string): Promise<void>;
  /** Masks secrets in text shown (start errors are already masked by the control). */
  mask?(text: string): string;
}

export interface InstallResult {
  name: string;
  status?: McpStatus;
  /** Nothing was written (secrets or the settings write failed). */
  error?: string;
}

export class McpInstaller {
  private env: NodeJS.ProcessEnv;
  constructor(private readonly deps: InstallerDeps) {
    this.env = deps.env ?? process.env;
  }

  /** npx / uvx by full path, or undefined. */
  findRunner(runner: Runner): string | undefined {
    return findProgram(runner, this.env);
  }

  get canInstallRunner(): boolean {
    return !!this.deps.runShell;
  }

  /**
   * Runs `winget install …` through the session's shell tool (it asks first), then reads the
   * user and machine PATH from the registry again and looks the program up. Returns its path, or
   * the message to show.
   */
  async installRunner(runner: Runner): Promise<{ path?: string; message: string }> {
    const w = WINGET[runner];
    if (!this.deps.runShell) return { message: `Install ${w.label} yourself (${w.command}), then open a new terminal.` };
    let result: string;
    try {
      result = await this.deps.runShell(w.command);
    } catch (e) {
      result = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    try {
      this.env = withFreshPath(this.env, await (this.deps.readPath ?? readRegistryPath)());
    } catch {
      // keep the old PATH
    }
    const found = this.findRunner(runner);
    if (found) {
      if (this.env.PATH) this.deps.onPath?.(this.env.PATH);
      return { path: found, message: `${w.label} is installed.` };
    }
    const first = cleanText((this.deps.mask ?? ((t: string) => t))(result.split(/\r?\n/)[0] ?? ""), 160);
    return { message: `${runner} still isn't found (${first}). If ${w.label} did install, open a new terminal and run zeechat again.` };
  }

  /** A free settings name for the plan. */
  nameFor(plan: InstallPlan): string {
    const names = new Set(this.deps.control.list().map((s) => s.name.toLowerCase()));
    return safeServerName(plan.registryName, (n) => names.has(n) || !!this.deps.control.nameTaken?.(n));
  }

  /** Stores secrets, writes the settings entry, starts it. */
  async install(plan: InstallPlan, values: Record<string, string>, name = this.nameFor(plan)): Promise<InstallResult> {
    const program = this.findRunner(plan.runner);
    if (!program) return { name, error: `${plan.runner} wasn't found.` };
    const built = buildServer(plan, values, program);
    if ("error" in built) return { name, error: built.error };
    const stored: string[] = [];
    const undo = async () => {
      for (const v of stored) await this.deps.deleteSecret(name, v).catch(() => {});
    };
    const say = (e: unknown) => cleanText((this.deps.mask ?? ((t: string) => t))(e instanceof Error ? e.message : String(e)), 300);
    // Secrets are keyed by server name: never store (and on failure delete) them for a name your
    // settings file already has, whatever its case.
    if (this.deps.userFile) {
      let servers: unknown;
      try {
        servers = await readUserSetting(this.deps.userFile, ["mcp", "servers"]);
      } catch (e) {
        return { name, error: `Couldn't read your settings: ${say(e)}. Nothing was installed.` };
      }
      if (servers && typeof servers === "object" && Object.keys(servers).some((k) => k.toLowerCase() === name.toLowerCase())) {
        return { name, error: `A server named ${name} is already in your settings file. Nothing was installed.` };
      }
    }
    for (const s of built.secrets) {
      try {
        await this.deps.setSecret(name, s.name, s.value);
        stored.push(s.name);
      } catch (e) {
        await undo();
        return { name, error: `Couldn't store ${s.name} in Windows Credential Manager: ${say(e)}. Nothing was installed.` };
      }
    }
    try {
      await this.deps.control.add(name, { command: built.command, ...(Object.keys(built.env).length ? { env: built.env } : {}) });
    } catch (e) {
      await undo();
      return { name, error: `Couldn't write your settings: ${say(e)}. Nothing was installed.` };
    }
    await this.deps.remember?.(name, plan.registryName).catch(() => {});
    let status: McpStatus | undefined;
    try {
      status = await this.deps.control.start(name);
    } catch (e) {
      status = { name, origin: "settings", state: "failed", reason: say(e), tools: 0, command: "" };
    }
    return { name, status };
  }
}

// ---- "Update to <version>" ----

/** A settings server's pinned package (`npx -y pkg@1.2.3` / `uvx pkg==1.2.3`), or undefined. */
export function pinnedPackage(command: readonly string[]): { runner: Runner; identifier: string; version: string; index: number } | undefined {
  const prog = path.win32.basename(command[0] ?? "").toLowerCase().replace(/\.(cmd|exe|bat)$/, "");
  if (prog === "npx") {
    if (command[1] !== "-y" && command[1] !== "--yes") return undefined;
    const m = /^(@?[^@\s]+)@([^@\s]+)$/.exec(command[2] ?? "");
    if (!m || !NPM_NAME.test(m[1]) || !VERSION.test(m[2])) return undefined;
    return { runner: "npx", identifier: m[1], version: m[2], index: 2 };
  }
  if (prog === "uvx") {
    const m = /^([^=\s]+)==([^=\s]+)$/.exec(command[1] ?? "");
    if (!m || !PYPI_NAME.test(m[1]) || !VERSION.test(m[2])) return undefined;
    return { runner: "uvx", identifier: m[1], version: m[2], index: 1 };
  }
  return undefined;
}

/** Sidecar: which registry server each installed settings server came from. */
export class InstallRecord {
  constructor(private readonly file: string) {}

  async read(): Promise<Record<string, string>> {
    try {
      const v: unknown = JSON.parse(await fs.readFile(this.file, "utf8"));
      const s = v && typeof v === "object" ? (v as { servers?: unknown }).servers : undefined;
      if (!s || typeof s !== "object") return {};
      return Object.fromEntries(Object.entries(s).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return {};
    }
  }

  async remember(server: string, registryName: string): Promise<void> {
    const servers = { ...(await this.read()), [server]: registryName };
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ servers }, null, 2));
    await fs.rename(tmp, this.file);
  }
}

/**
 * Whether a newer version's plan needs settings the current entry lacks: a fixed or required env
 * variable it doesn't set, a fixed argument it doesn't pass, or more required arguments than it has.
 */
export function needsNewSettings(plan: InstallPlan, args: readonly string[], envNames: readonly string[]): boolean {
  const have = new Set(envNames.map((n) => n.toLowerCase()));
  const required = new Set(plan.fields.filter((f) => f.required).map((f) => f.key));
  for (const e of plan.env) if (("fixed" in e || required.has(e.field)) && !have.has(e.name.toLowerCase())) return true;
  const left = [...args];
  let minimum = 0;
  for (const a of plan.args) {
    if ("fixed" in a) {
      minimum += a.fixed.length;
      for (const t of a.fixed) {
        const i = left.indexOf(t);
        if (i < 0) return true;
        left.splice(i, 1);
      }
    } else if (required.has(a.field)) minimum += a.flag ? 2 : 1;
  }
  return args.length < minimum;
}

export interface UpdateDeps {
  registry: Pick<RegistryClient, "latest" | "search">;
  /** The user's own settings file. */
  userFile: string;
  control: { setCommand(name: string, command: string[]): Promise<void>; restart(name: string): Promise<McpStatus>; list(): McpStatus[] };
  record?: Pick<InstallRecord, "read">;
}

/** A newer registry version for a pinned settings server, with what the confirmation shows. */
export interface UpdateOffer {
  version: string;
  /** The version pinned now. */
  from: string;
  source: "npm" | "PyPI";
  /** The registry's repository link (cleaned), if any. */
  repository?: string;
  needsReinstall: boolean;
}

/** Offers and applies "Update to <version>" for pinned settings servers. */
export class McpUpdates {
  constructor(private readonly deps: UpdateDeps) {}

  private async command(name: string): Promise<string[] | undefined> {
    const v = await readUserSetting(this.deps.userFile, ["mcp", "servers", name, "command"]);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
  }

  /**
   * The registry's newer version for this server, or undefined. `needsReinstall`: the newer
   * version asks for arguments or variables this entry doesn't have, so only the pin can't be
   * changed (install it again from the browser instead).
   */
  async check(name: string): Promise<UpdateOffer | undefined> {
    const cmd = await this.command(name);
    const pin = cmd && pinnedPackage(cmd);
    if (!cmd || !pin) return undefined;
    const type = pin.runner === "npx" ? "npm" : "pypi";
    const matches = (e: RegistryEntry) => {
      const plan = planInstall(e);
      return plan.ok && plan.plan.runner === pin.runner && plan.plan.identifier === pin.identifier ? plan.plan : undefined;
    };
    let latest: InstallPlan | undefined;
    const registryName = (await this.deps.record?.read())?.[name];
    if (registryName) {
      const e = await this.deps.registry.latest(registryName);
      latest = e ? matches(e) : undefined;
    } else {
      const base = pin.identifier.split("/").pop()!;
      if (Array.from(base).length >= 3) {
        const page = await this.deps.registry.search(base);
        for (const e of page.entries) {
          if (!e.server.packages.some((p) => p.registryType === type && p.identifier === pin.identifier)) continue;
          latest = matches(e);
          if (latest) break;
        }
      }
    }
    if (!latest || compareVersions(latest.version, pin.version) <= 0) return undefined;
    const env = await readUserSetting(this.deps.userFile, ["mcp", "servers", name, "env"]);
    return {
      version: latest.version,
      from: pin.version,
      source: latest.source,
      ...(latest.repository ? { repository: latest.repository } : {}),
      needsReinstall: needsNewSettings(latest, cmd.slice(pin.index + 1), env && typeof env === "object" ? Object.keys(env) : []),
    };
  }

  /** Rewrites the pin (env and everything else kept), then restarts it unless it is off. */
  async apply(name: string, version: string): Promise<McpStatus | undefined> {
    if (!VERSION.test(version)) throw new Error(`"${cleanText(version, 40)}" isn't an exact version.`);
    const cmd = await this.command(name);
    const pin = cmd && pinnedPackage(cmd);
    if (!cmd || !pin) throw new Error(`${name} isn't a pinned npx or uvx server in your settings file.`);
    const next = [...cmd];
    next[pin.index] = pin.runner === "npx" ? `${pin.identifier}@${version}` : `${pin.identifier}==${version}`;
    await this.deps.control.setCommand(name, next);
    const st = this.deps.control.list().find((s) => s.name === name);
    if (!st || st.state === "off") return st;
    return this.deps.control.restart(name);
  }
}
