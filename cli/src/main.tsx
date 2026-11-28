// The terminal program's entry: arguments, the terminal check, the backend (zeechat-host), the
// settings files and the folder trust screen (before anything from a project can run), the
// desktop's settings and providers, then the full-screen UI in the terminal's alternate screen.
//
// Every way out (/exit, Ctrl+C twice, SIGINT, SIGBREAK, SIGHUP, a crash, the backend stopping)
// leaves the alternate screen, shows the cursor and switches off bracketed paste and mouse
// reporting first, then stops the session, the MCP servers and the backend (bounded).

import fs from "node:fs";
import path from "node:path";
import { render, type Instance } from "ink";
import { ready as yogaReady } from "yoga-layout";
import { contextLimitFor } from "../../src/engine/params";
import { serversChangedByOthers, stopMcp, type McpSettings } from "./agent/mcp";
import { McpControl } from "./mcp/control";
import { InstallRecord, McpInstaller, McpUpdates } from "./mcp/install";
import { RegistryClient } from "./mcp/registry";
import { deleteCliSecret, setCliSecret } from "./mcp/secrets";
import { AgentSession } from "./agent/session";
import { parseArgs, USAGE, type Args } from "./args";
import { checkDefaultAgent, loadAgents } from "./agents/registry";
import { loadCommands } from "./commands/registry";
import { loadConfig, type LoadedConfig } from "./config/load";
import { agentConvParams, modelName, pickModel, smallModelOf } from "./config/model";
import { settingsOrigins } from "./config/settingsProviders";
import { CliState, type ModelRef } from "./config/state";
import { guideNotice, openUserGuide } from "./guide";
import { HostClient, hostExePath, type HostError } from "./host/client";
import { loadInstructionsSync } from "./instructions/load";
import { skillToggler } from "./skills/control";
import { SkillIndex, skillsIndexPath } from "./skills/index";
import { SkillInstaller } from "./skills/install";
import { loadSkillsSync, skillDirs, type SkillSourceOptions } from "./skills/load";
import { Gate } from "./permissions/gate";
import { validateRules, type RuleLayer } from "./permissions/rules";
import { deleteSession, findSession, listSessions, loadSession, pruneSessions, type StoredSession } from "./sessions/store";
import { PermissionStore } from "./permissions/store";
import { globalSettingsPath, projectRoot } from "./settings/discover";
import { configInit, configPathLines, writeStarter } from "./settings/init";
import { loadSettings } from "./settings/load";
import { SecretBook } from "./settings/secretBook";
import { SETTINGS_FILE } from "./settings/schema";
import { writeThemeSetting } from "./settings/writeTheme";
import { setHost } from "./shim/core";
import { detectShell } from "./tools/shell";
import { approvalsTrustedFor, checkTrust, effectiveSettings, gitTrustedFor, resolveSettings, unionSkillsDisabled, untrustedNotices, type ResolvedSettings, type TrustAnswer, type TrustCheck } from "./trust/apply";
import { openInEditor } from "./trust/open";
import { safeSettings } from "./trust/risky";
import { TrustStore } from "./trust/store";
import { App, type ConfigControl, type ModelChoice, type ThemeControl } from "./ui/App";
import type { SkillsBackend } from "./ui/SkillsView";
import { renderConfig } from "./ui/ConfigView";
import { entriesFromMessages } from "./ui/history";
import { mouseEnabled, resolveKeybinds } from "./ui/keybinds";
import { findCredentialManager, gitStatus } from "./ui/gitStatus";
import { checkConnection, gitInfo } from "./git/info";
import { PromptBridge } from "./ui/promptBridge";
import { clean } from "./ui/lines";
import { RENDER_OPTIONS } from "./ui/renderOptions";
import { TrustScreen } from "./ui/TrustScreen";
import { probeBackground } from "./theme/background";
import { autoTheme } from "./theme/builtin";
import { detectColorDepth, isConhost, type ColorDepth } from "./theme/color";
import { isExplicitTheme, pickTheme, statusLook, ThemeProvider } from "./theme/context";
import { wantAsciiGlyphs } from "./theme/glyphs";
import { loadThemes } from "./theme/load";
import type { Background, Theme } from "./theme/roles";
import { highlightReport } from "./ui/highlight";

const REINSTALL = "Reinstall ZeeChat if this keeps happening.";
/** Longest wait on exit for the session, the MCP servers and the backend to stop. */
const EXIT_TIMEOUT_MS = 6000;
/** state.json id of the one-time light-console tip. */
const LIGHT_CONSOLE_TIP_ID = "light-console";

const errText = (e: unknown) =>
  e instanceof Error ? e.message : typeof e === "object" && e && typeof (e as HostError).message === "string" ? (e as HostError).message : String(e);

const delay = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

// ---- the terminal's modes ----

/** Mouse-wheel reporting: ZEECHAT_MOUSE until the settings are read, then `tui.mouse` under it. */
let mouseOn = mouseEnabled(undefined, process.env);
let screenOn = false;

const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1006l\x1b[?1000l";

function writeNow(s: string): void {
  try {
    fs.writeSync(process.stdout.fd, s);
  } catch {
    // stdout is gone; nothing left to restore
  }
}

function enterScreen(): void {
  if (screenOn) return;
  screenOn = true;
  // Alternate screen, cleared; bracketed paste; mouse wheel (SGR) reporting.
  writeNow("\x1b[?1049h\x1b[2J\x1b[H\x1b[?2004h" + (mouseOn ? MOUSE_ON : ""));
}

/** Switches mouse-wheel reporting (now, when the screen is up). */
function setMouse(on: boolean): void {
  if (on === mouseOn) return;
  mouseOn = on;
  if (screenOn) writeNow(on ? MOUSE_ON : MOUSE_OFF);
}

/** Restores the terminal (safe to call any number of times, from any exit path). */
function leaveScreen(): void {
  if (!screenOn) return;
  screenOn = false;
  writeNow((mouseOn ? MOUSE_OFF : "") + "\x1b[?2004l\x1b[?1049l\x1b[?25h");
}

/** The engine must not write over the screen: console output is dropped while it is up. */
function muteConsole(): void {
  const none = () => {};
  console.log = none;
  console.info = none;
  console.warn = none;
  console.error = none;
  console.debug = none;
}

/** What the terminal can show: its colour depth and whether its background is dark or light. */
interface Look {
  depth: ColorDepth;
  background: Background;
  /** The background was answered by the terminal (OSC 11), not assumed. */
  detected: boolean;
}

function modelChoices(config: LoadedConfig): ModelChoice[] {
  return config.providers.flatMap(({ cfg, origin }) =>
    cfg.models.map((m) => ({ ref: { providerId: cfg.id, modelId: m.id }, label: m.label || m.id, provider: cfg.name || cfg.id, origin })),
  );
}

/**
 * Shows the trust screen until the user trusts the folder, picks safe settings, or presses Ctrl+C.
 * "Show the file" opens the editor and keeps the screen up.
 */
function askTrust(check: TrustCheck, look: Look, onMount: (screen: Instance | undefined) => void): Promise<TrustAnswer> {
  return new Promise((resolve) => {
    let screen: Instance | undefined;
    const done = (c: TrustAnswer) => {
      try {
        screen?.unmount();
      } catch {
        // already gone
      }
      // As after the background probe: stop reading until the app's Ink instance takes stdin, so
      // the console isn't left reading (cooked, echoing) across the hand-over.
      process.stdin.pause();
      onMount(undefined);
      writeNow("\x1b[2J\x1b[H");
      resolve(c);
    };
    // Before the settings are read: the automatic theme for the background (scarlet on dark).
    screen = render(
      <ThemeProvider theme={autoTheme(look.background)} depth={look.depth} background={look.background} ascii={wantAsciiGlyphs(undefined)} plainStatus={!look.detected}>
        <TrustScreen
          parts={check.parts}
          changed={check.status === "changed" ? check.changed : undefined}
          firstVisit={check.firstVisit}
          file={check.file}
          width={Math.max(40, process.stdout.columns || 80)}
          maxRows={Math.max(12, process.stdout.rows || 24)}
          onChoice={(c) => {
            if (c === "show") return openInEditor(check.file);
            done(c);
          }}
          onCancel={() => done("cancel")}
        />
      </ThemeProvider>,
      RENDER_OPTIONS,
    );
    onMount(screen);
  });
}

/**
 * Every secret this process has seen (each settings load, every provider's key and header values):
 * anything printed, an error or a crash's stack included, is masked with all of them.
 */
const seenSecrets = new SecretBook();

/** For printed output: no control characters, known secrets masked. */
function printable(text: string): string {
  return seenSecrets.mask(clean(text));
}

/** An error for stderr, masked (its message or stack can echo a token). */
const errLine = (e: unknown) => `zeechat: ${printable(errText(e))}\n`;

/** `--check-settings`: the settings files' warnings and the folder's trust status, then exit. */
async function checkSettings(folder: string): Promise<number> {
  let host: HostClient;
  try {
    host = HostClient.start(hostExePath());
    setHost(host);
  } catch (e) {
    process.stderr.write(errLine(e));
    return 1;
  }
  try {
    const dataDir = await host.invoke<string>("app_data_dir");
    // Never trusts anything: the project file is read as for an untrusted folder (R4).
    const loaded = await loadSettings({ folder, dataDir });
    seenSecrets.add(loaded.secretValues);
    const out = (s: string) => process.stdout.write(printable(s) + "\n");
    for (const s of loaded.sources) out(`settings (${s.scope}): ${s.path}`);
    if (loaded.sources.length === 0) out("settings: no settings files");
    for (const w of loaded.warnings) process.stderr.write(printable(w) + "\n");
    const store = new TrustStore(path.join(dataDir, "cli", "trust.json"));
    await store.load();
    const check = await checkTrust(loaded, folder, store);
    out(`trust: ${check.status} (${check.parts.length} part(s) that can run programs)`);
    for (const p of check.parts) out(`  • ${p.label}`);
    out(`theme: ${String(effectiveSettings(loaded).theme)}`);
    return 0;
  } catch (e) {
    process.stderr.write(errLine(e));
    return 1;
  } finally {
    await Promise.race([host.stop().catch(() => {}), delay(3000)]);
  }
}

/** `zeechat config init [--project]` and `zeechat config path`: no screen, print and exit. */
async function configCommand(args: Extract<Args, { kind: "config-init" | "config-path" }>, folder: string): Promise<number> {
  let host: HostClient;
  try {
    host = HostClient.start(hostExePath());
    setHost(host);
  } catch (e) {
    process.stderr.write(errLine(e));
    return 1;
  }
  try {
    const dataDir = await host.invoke<string>("app_data_dir");
    const out = (s: string) => process.stdout.write(clean(s) + "\n");
    if (args.kind === "config-path") {
      for (const line of await configPathLines({ dataDir, folder, ...(args.config ? { configPath: args.config } : {}) })) out(line);
      return 0;
    }
    const r = await configInit({ dataDir, folder, project: args.project });
    if (!r.created) {
      process.stderr.write(`zeechat: ${clean(r.path)} already exists; it was not changed.\n`);
      return 1;
    }
    out(`Wrote ${r.path}`);
    out(`Every setting in it is a comment until you remove the //; inside zeechat, /config shows what is in effect.`);
    return 0;
  } catch (e) {
    process.stderr.write(errLine(e));
    return 1;
  } finally {
    await Promise.race([host.stop().catch(() => {}), delay(3000)]);
  }
}

async function main(argv: string[]): Promise<number> {
  // Hidden, for checking a build (only with ZEECHAT_DEV=1): proves the bundled highlighter works
  // inside the SEA.
  if (argv[0] === "--dev-highlight" && process.env.ZEECHAT_DEV === "1") {
    process.stdout.write(await highlightReport());
    return 0;
  }
  const args = parseArgs(argv);
  if (args.kind === "version") {
    process.stdout.write(`zeechat ${__ZEECHAT_VERSION__}\n`);
    return 0;
  }
  if (args.kind === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.kind === "guide") {
    // No terminal or backend needed: print where it is and open it.
    process.stdout.write(`${clean(guideNotice(await openUserGuide()))}\n`);
    return 0;
  }
  if (args.kind === "error") {
    process.stderr.write(`zeechat: ${args.message}\nRun zeechat --help for the options.\n`);
    return 2;
  }
  const folder = process.cwd();
  if (args.kind === "check-settings") return checkSettings(folder);
  if (args.kind === "config-init" || args.kind === "config-path") return configCommand(args, folder);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("zeechat needs an interactive terminal.\n");
    return 2;
  }
  // Asked before anything reads the keyboard, so the terminal's answer is never typed (≤ 150 ms,
  // Windows Terminal only).
  const probed = await probeBackground();
  const look: Look = { depth: detectColorDepth(process.env, isConhost()), background: probed.background, detected: probed.detected };

  // ---- the backend ----
  let host: HostClient;
  let dataDir: string;
  try {
    host = HostClient.start(hostExePath());
    setHost(host);
    dataDir = await host.invoke<string>("app_data_dir");
  } catch (e) {
    process.stderr.write(`${errLine(e)}${REINSTALL}\n`);
    return 1;
  }
  // ---- exit paths: registered before the screen first changes (the trust screen), so every way
  // out restores the terminal and stops what has started, bounded ----
  const prompts = new PromptBridge();
  const sessions = new Set<AgentSession>();
  let mcpConfig: LoadedConfig | undefined;
  let mcpSettings: McpSettings;
  /** Every MCP server of the session, including ones `/mcp` adds later: all stopped on exit. */
  let mcpControl: McpControl | undefined;
  let app: Instance | undefined;
  let exiting: Promise<number> | undefined;
  const shutdown = (code: number, message?: string): Promise<number> => {
    exiting ??= (async () => {
      prompts.cancelAll();
      try {
        app?.unmount();
      } catch {
        // already gone
      }
      leaveScreen();
      // Every way out is masked: a crash's stack or the backend's message can echo a token.
      if (message) process.stderr.write(seenSecrets.mask(message) + "\n");
      const cleanup = (async () => {
        await Promise.all([...sessions].map((s) => s.dispose().catch(() => {})));
        if (mcpControl) await mcpControl.stopAll().catch(() => {});
        else if (mcpConfig) await stopMcp(mcpConfig, mcpSettings).catch(() => {});
        await host.stop().catch(() => {});
      })();
      await Promise.race([cleanup, delay(EXIT_TIMEOUT_MS)]);
      return code;
    })();
    return exiting;
  };
  const exitWith = (code: number, message?: string) => void shutdown(code, message).then((c) => process.exit(c));
  const quit = (code: number, message: string) => shutdown(code, message);

  process.on("exit", leaveScreen);
  process.on("SIGINT", () => exitWith(130));
  process.on("SIGBREAK", () => exitWith(130));
  process.on("SIGHUP", () => exitWith(129));
  const crash = (e: unknown) => {
    leaveScreen();
    exitWith(1, seenSecrets.mask(`zeechat: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  host.on("fatal", (p) => exitWith(1, `zeechat: ${(p as { message?: string })?.message ?? "the backend stopped"}\n${REINSTALL}`));

  // ---- the settings files and folder trust (before anything from them can run) ----
  const trustNotices: string[] = [];
  const trustStore = new TrustStore(path.join(dataDir, "cli", "trust.json"));
  try {
    await trustStore.load();
  } catch (e) {
    trustNotices.push(`Couldn't read the trusted folders (${errText(e)}); this folder is not trusted this session.`);
  }
  const settingsOpts = {
    folder,
    dataDir,
    ...(args.config ? { configPath: args.config } : {}),
    flags: { model: args.model, theme: args.theme },
  };
  let declinedFolder: string | undefined;
  const resolved = await resolveSettings(settingsOpts, trustStore, async (check) => {
    await yogaReady;
    if (exiting) return "cancel";
    enterScreen();
    muteConsole();
    const answer = await askTrust(check, look, (i) => (app = i));
    if (answer === "cancel" && check.firstVisit) declinedFolder = check.folder;
    return answer;
  });
  if (exiting) return exiting;
  // The first-visit No is an answer, not an interruption: exit code 0.
  if (!resolved && declinedFolder !== undefined) return quit(0, `zeechat: not trusted; nothing was done in ${declinedFolder}.`);
  if (!resolved) return quit(130, "zeechat: stopped at the trust screen; nothing from the folder's settings was used.");
  trustNotices.push(...resolved.notices);
  const safeNotice = (file: string) =>
    `Using safe settings only from ${file}: its allow rules, MCP servers, shell program and env, providers and command agents are skipped.`;
  if (resolved.outcome === "safe") trustNotices.push(safeNotice(resolved.check.file));
  // `/config reload` replaces these (see `reload` below).
  let loadedSettings = resolved.loaded;
  // Global file + project file (whole if trusted, else its safe settings) + flags.
  let settings = effectiveSettings(loadedSettings);
  setMouse(mouseEnabled(settings.tui?.mouse, process.env));
  const origins = settingsOrigins(loadedSettings);
  // The union of every load's secrets and every provider's key and header values (see SecretBook).
  seenSecrets.add(loadedSettings.secretValues);
  const masked = (text: string) => seenSecrets.mask(text);

  // ---- settings, providers and the model ----
  let config: LoadedConfig & { warnings: string[] };
  try {
    config = await loadConfig(settings, origins);
  } catch (e) {
    return quit(1, masked(`zeechat: couldn't read ZeeChat's settings: ${errText(e)}\n${REINSTALL}`));
  }
  mcpConfig = config;
  mcpSettings = settings.mcp;
  // The desktop providers' keys and header values too: they never pass through the settings files.
  seenSecrets.addProviders(config.providers);
  const models = modelChoices(config);
  if (models.length === 0) {
    return quit(1, masked([...loadedSettings.warnings, ...config.warnings, "No models found. Open the ZeeChat app and add a provider first."].join("\n")));
  }
  const state = new CliState(dataDir);
  await state.load();
  const modelNotices: string[] = [];
  const initial = pickModel(config, state, args.model, (n) => modelNotices.push(n));
  if (!initial) {
    const some = models.slice(0, 5).map((m) => `  ${m.provider}/${m.ref.modelId}`);
    return quit(2, masked(`zeechat: no model "${args.model}". Use --model <provider>/<model>, for example:\n${some.join("\n")}`));
  }

  // ---- -c / --session: the session to carry on, and the old sessions to clear out ----
  let resume: StoredSession | undefined;
  let resumedTitle = "";
  let initialModel = initial;
  const sessionNotices: string[] = [];
  if (args.continue || args.session !== undefined) {
    let listed: Awaited<ReturnType<typeof listSessions>>;
    try {
      listed = await listSessions(dataDir, folder);
    } catch (e) {
      return quit(1, masked(`zeechat: couldn't read the saved sessions: ${errText(e)}`));
    }
    sessionNotices.push(...listed.warnings);
    const found = args.session !== undefined ? findSession(listed.sessions, args.session) : listed.sessions[0];
    if (found === "ambiguous") return quit(1, masked(`zeechat: "${args.session}" matches more than one session in this folder; give more of the id.`));
    if (!found) {
      if (args.session !== undefined) return quit(1, masked(`zeechat: no session "${args.session}" in this folder`));
      sessionNotices.push("No earlier session in this folder to continue; starting a new one.");
    } else {
      resumedTitle = found.title;
      try {
        // The file name is the id (a copied file may say another inside).
        resume = { ...(await loadSession(found.file)), id: found.id };
      } catch (e) {
        return quit(1, masked(`zeechat: couldn't read that session: ${errText(e)}`));
      }
      // --model wins; otherwise the session's own model, or the usual pick when it's gone.
      if (args.model === undefined) {
        const own = models.find((m) => m.ref.providerId === resume!.providerId && m.ref.modelId === resume!.modelId);
        if (own) initialModel = own.ref;
        else sessionNotices.push(`The model ${resume.modelId} from that session isn't available; using ${modelName(config, initial)}.`);
      }
    }
  }
  void state.setLastModel(initialModel).catch(() => {});
  try {
    const keepDays = settings.sessions?.keep_days ?? 90;
    const removed = await pruneSessions(dataDir, folder, keepDays, new Set(resume ? [resume.id] : []));
    if (removed > 0) sessionNotices.push(`Removed ${removed} sessions older than ${keepDays} days.`);
  } catch {
    // A folder that can't be cleaned this time is cleaned at the next start.
  }
  const initialEntries = resume ? entriesFromMessages(resume.messages) : undefined;
  if (resume) sessionNotices.push(`Resumed "${resumedTitle}" (${resume.messages.length} messages).`);

  const notices = [...loadedSettings.warnings, ...trustNotices, ...untrustedNotices(loadedSettings), ...config.warnings, ...modelNotices, ...sessionNotices].map(masked);
  const store = new PermissionStore(path.join(dataDir, "cli", "permissions.json"));
  try {
    await store.load();
  } catch (e) {
    notices.push(masked(`Couldn't read the saved shell permissions (${errText(e)}); none apply this session.`));
  }
  // The shell program is fixed for the run (the gate's PowerShell-only allow rules depend on it).
  // By absolute path only (R19); a shell that can't be found stops zeechat rather than guess.
  let shell: Awaited<ReturnType<typeof detectShell>>;
  try {
    shell = await detectShell(settings.shell?.program);
  } catch (e) {
    return quit(1, masked(`zeechat: ${errText(e)}`));
  }
  const shellProgram = settings.shell?.program;
  // Each settings file's own rules, with its trust: allow rules count only from trusted files.
  const ruleLayersOf = (loaded: typeof loadedSettings): RuleLayer[] =>
    loaded.sources.filter((s) => s.settings.permissions).map((s) => ({ source: s.path, trusted: s.trusted, rules: s.settings.permissions }));
  const ruleLayers = ruleLayersOf(loadedSettings);
  for (const l of ruleLayers) if (l.trusted) notices.push(...validateRules(l));
  // Only PowerShell commands can be allowed without asking (cmd and other shells always ask).
  // "Always allow" approvals belong to the project (its settings file's folder or git root), not the exact start folder.
  const approvalsFolder = await projectRoot(folder, args.config ? undefined : resolved.check.project?.path);
  // "Always allow" on every prompt and auto-approve need a trusted folder (a trust record, not safe settings).
  const gate = new Gate(folder, store, prompts.ask, {
    layers: ruleLayers,
    shellFamily: shell.family,
    projectFolder: approvalsFolder,
    trusted: approvalsTrustedFor(resolved, trustStore),
  });

  // Project instructions are read once per session (the system prompt stays byte-stable); /new rereads.
  const readInstructions = () => loadInstructionsSync({ folder, dataDir, settings, sources: loadedSettings.sources });
  let firstInstructions: ReturnType<typeof readInstructions> | undefined = readInstructions();
  notices.push(...firstInstructions.warnings.map(masked));
  // Slash commands: the project's command files sit with its settings (the trust check's folder);
  // untrusted, they load without their `agent`. Each file's `commands` are passed separately (never
  // the merged view), so a project's entry can't rewrite part of the user's own.
  const customSources = (r: ResolvedSettings) => {
    const projectSource = r.check.project;
    return {
      folder: r.check.folder,
      dataDir,
      settings: r.loaded.sources.find((s) => s.scope === "global")?.settings ?? {},
      ...(projectSource
        ? { projectSettings: { path: projectSource.path, settings: projectSource.trusted ? projectSource.settings : safeSettings(projectSource.settings) } }
        : {}),
      trusted: r.outcome === "trusted",
    };
  };
  const readCommands = (r: ResolvedSettings) => loadCommands(customSources(r));
  // Agents come from the same places, with the same trust rules.
  const readAgents = (r: ResolvedSettings) => loadAgents(customSources(r));
  const { commands, warnings: commandWarnings } = await readCommands(resolved);
  notices.push(...commandWarnings.map(masked));
  const firstAgents = await readAgents(resolved);
  let agents = firstAgents.agents;
  notices.push(...firstAgents.warnings.map(masked));
  // An unknown default_agent is said now (not with the first turn), and the session starts in build.
  const defaultAgentWarning = checkDefaultAgent(agents, settings.default_agent).warning;
  if (defaultAgentWarning) notices.push(masked(defaultAgentWarning));
  // Themes: built-in, the user's, the project's (only colours, so trust doesn't matter; files are
  // read only inside the project folder).
  let { themes, warnings: themeWarnings } = await loadThemes({ dataDir, folder: resolved.check.folder });
  const picked = pickTheme(settings.theme, themes, look.background);
  /** The theme in effect, and the one `/theme` is previewing. */
  let activeTheme = picked.theme;
  let previewTheme: Theme | undefined;
  // Background only assumed and no theme chosen on purpose: status text plain, markers coloured
  // (ruling R13), and once, in conhost, a tip for light consoles.
  const status = statusLook({
    detected: look.detected,
    explicitTheme: isExplicitTheme(loadedSettings.sources.map((s) => s.settings.theme)),
    conhost: isConhost(),
    tipShown: state.tipShown(LIGHT_CONSOLE_TIP_ID),
  });
  if (status.tip) {
    notices.push(status.tip);
    void state.markTipShown(LIGHT_CONSOLE_TIP_ID).catch(() => {});
  }
  notices.push(...[...themeWarnings, ...(picked.warning ? [picked.warning] : [])].map(masked));
  /** Picking a theme in /theme (or previewing one) is choosing it on purpose: full colours (R13). */
  let plainStatus = status.plainStatus;
  let ascii = wantAsciiGlyphs(settings.tui?.ascii);
  const keyWarnings: string[] = [];
  const keybinds = resolveKeybinds(settings.keybinds, (w) => keyWarnings.push(w));
  notices.push(...keyWarnings.map(masked));
  /** The stored session the first `createSession` carries on (`-c` / `--session`); /new starts empty. */
  let startResume = resume;
  /** The session the screen took last (the one whose agent rules the gate holds). */
  let latestSession: AgentSession | undefined;
  /** Where the session's skills come from (the project folder: where the settings file is, found walking up, like commands and agents). */
  const skillSource = (): SkillSourceOptions => ({
    ...skillDirs(dataDir, resolvedNow.check.folder),
    projectTrusted: () => approvalsTrustedFor(resolvedNow, trustStore),
    disabled: () => settings.skills?.disabled,
  });
  const createSession =(model: ModelRef, resumeFrom?: StoredSession, agent?: string) => {
    const fresh = firstInstructions ? undefined : readInstructions();
    const instructions = fresh ? { ...fresh, warnings: fresh.warnings.map(masked) } : { ...firstInstructions!, warnings: [] };
    firstInstructions = undefined;
    const resumed = resumeFrom ?? startResume;
    startResume = undefined;
    const small = smallModelOf(config, settings);
    const s = new AgentSession({
      folder, config, host, gate, shell, settings, model, dataDir, secrets: seenSecrets.values, instructions,
      // The project folder (where the settings file is, found walking up), like commands and agents.
      skills: skillSource(),
      agents,
      ...(small ? { smallModel: small } : {}),
      // A resumed session restores its own agent (passing one would override it); a new one starts
      // in the screen's agent, else `default_agent`.
      ...(resumed ? { resume: resumed } : { agent: agent ?? checkDefaultAgent(agents, settings.default_agent).agent }),
    });
    sessions.add(s);
    latestSession = s;
    return s;
  };
  // `/sessions`: the folder's saved sessions. Opening one builds its session (the stored model; the
  // screen swaps in the current one when that model is gone) and carries its approvals nowhere:
  // AgentSession clears the gate's session approvals itself.
  const sessionsControl = {
    list: async () => (await listSessions(dataDir, folder)).sessions,
    open: async (id: string) => {
      const listed = (await listSessions(dataDir, folder)).sessions.find((s) => s.id === id);
      if (!listed) throw new Error("That session is gone.");
      const stored = { ...(await loadSession(listed.file)), id: listed.id };
      return createSession({ providerId: stored.providerId, modelId: stored.modelId }, stored);
    },
    remove: (id: string) => deleteSession(dataDir, folder, id),
  };
  const contextLimit = (m: ModelRef) => {
    const p = config.providers.find((x) => x.cfg.id === m.providerId)?.cfg;
    if (!p) return undefined;
    const params = agentConvParams(p, m.modelId, config.settings);
    return contextLimitFor(p, m.modelId, config.settings, params ? { params } : undefined);
  };
  // MCP servers start only after the exit paths above exist, so even an early Ctrl+C stops them.
  // Errors are masked: a settings server's env values (secretValues) must not reach the screen.
  // `git status` (the header's dirty mark) runs, hardened, unless the user chose safe settings for
  // this folder (R14 revised). With safe settings the branch is read from .git/HEAD without git.
  // Worked out again on `/config reload` (a reload can switch to safe settings).
  let gitTrusted = gitTrustedFor(resolved, trustStore, folder);
  // A settings server's `{secret:}` values join every mask set before that server starts.
  const onMcpSecrets = (values: string[]) => {
    seenSecrets.add(values);
    for (const s of sessions) s.addSecrets(values);
  };
  mcpControl = new McpControl({
    config,
    settings: settings.mcp,
    processEnv: process.env,
    onSecrets: onMcpSecrets,
    changedBy: serversChangedByOthers(loadedSettings),
    userFile: globalSettingsPath(dataDir),
    deleteSecret: deleteCliSecret,
    mask: masked,
  });
  const mcpStart = mcpControl.hasServers() ? mcpControl.startAll() : undefined;
  // `/mcp` → `b`: the MCP Registry (read through the host's HTTP path, cached 1 h), installs into
  // the user's own settings file, and "Update to" for pinned servers.
  const registryClient = new RegistryClient();
  const installRecord = new InstallRecord(path.join(dataDir, "cli", "mcp-registry.json"));
  const control = mcpControl;
  const mcpRegistry = {
    registry: registryClient,
    installer: (runShell: (command: string) => Promise<string>) =>
      new McpInstaller({
        control,
        userFile: globalSettingsPath(dataDir),
        setSecret: setCliSecret,
        deleteSecret: deleteCliSecret,
        runShell,
        // After a winget install: servers started from now on, and this session's own lookups
        // (shell tool, program search), see the new PATH (the session's PATH with only the new
        // folders put in front, see withFreshPath); the settings file never gets it.
        onPath: (p) => {
          control.setPath(p);
          process.env.PATH = p;
        },
        remember: (server, name) => installRecord.remember(server, name),
        mask: masked,
      }),
    updates: new McpUpdates({ registry: registryClient, userFile: globalSettingsPath(dataDir), control, record: installRecord }),
  };
  const laterNotices = mcpStart?.then((r) => [...r.notices.map(masked), ...r.errors.map((e) => masked(`An MCP server didn't start: ${e}`))]);
  const mcpNames = mcpStart?.then((r) => r.servers.map(masked));

  // ---- /theme ----
  const findTheme = (name: string) => themes.find((t) => t.name.toLowerCase() === name.toLowerCase());
  const redraw = () => app?.rerender(tree());
  const themeControl: ThemeControl = {
    get names() {
      return themes.map((t) => t.name);
    },
    current: () => activeTheme.name,
    preview: (name) => {
      previewTheme = name === undefined ? undefined : findTheme(name);
      redraw();
    },
    pick: async (name) => {
      const t = findTheme(name);
      if (!t) return [`No theme named "${name}".`];
      activeTheme = t;
      previewTheme = undefined;
      plainStatus = false;
      redraw();
      const file = globalSettingsPath(dataDir);
      try {
        await writeThemeSetting(file, t.name);
      } catch (e) {
        return [masked(`Theme: ${t.name} for this session; couldn't save it (${errText(e)}).`)];
      }
      const out = [`Theme: ${t.name}, saved in ${file}.`];
      // A project file or --theme sets it too: that one wins here next time.
      const over = loadedSettings.sources.filter((s) => s.scope !== "global" && s.settings.theme !== undefined && s.settings.theme !== t.name);
      for (const s of over) out.push(s.scope === "flag" ? `--theme ${s.settings.theme} was given for this run; your setting applies from the next run without it.` : `${s.path} sets "theme": "${s.settings.theme}", which wins in this folder from the next start.`);
      return out.map(masked);
    },
  };

  // ---- /config ----
  const openAndSay = async (file: string, created: boolean): Promise<string> => {
    const made = created ? `Created ${file} (a commented starter). ` : "";
    return (await openInEditor(file))
      ? `${made}Opened ${file} in your editor; press r here after saving it.`
      : `${made}Couldn't open an editor; open ${file} yourself, then press r here.`;
  };
  let resolvedNow = resolved;
  const configControl: ConfigControl = {
    lines: () => renderConfig(settings, loadedSettings.sources, seenSecrets.values),
    openFile: (file) => openInEditor(file),
    open: async (which) => {
      if (which === "global") {
        const file = globalSettingsPath(dataDir);
        return masked(await openAndSay(file, await writeStarter(file, "global")));
      }
      // The project file in effect (or --config's), else a new one here.
      const file = resolvedNow.check.project?.path ?? (args.config ? path.resolve(folder, args.config) : path.join(folder, SETTINGS_FILE));
      return masked(await openAndSay(file, await writeStarter(file, "project")));
    },
    reload: async (ask) => {
      const r = await resolveSettings(settingsOpts, trustStore, ask);
      if (!r) return { notices: ["Reload stopped; the settings are unchanged."] };
      const before = settings;
      const wasTrusted = resolvedNow.outcome === "trusted";
      resolvedNow = r;
      loadedSettings = r.loaded;
      seenSecrets.add(loadedSettings.secretValues);
      gitTrusted = gitTrustedFor(r, trustStore, folder);
      settings = effectiveSettings(loadedSettings);
      const out: string[] = [...r.notices, ...(r.outcome === "safe" ? [safeNotice(r.check.file)] : []), ...loadedSettings.warnings, ...untrustedNotices(loadedSettings)];
      // Safe settings now, trusted before: what the trusted file started can't be taken back here.
      if (wasTrusted && r.outcome === "safe") {
        out.push(
          `Careful: MCP servers and the shell program started from ${r.check.file} while it was trusted keep running until you restart ZeeChat. Restart to use the safe settings only.`,
        );
      }
      // Permission rules: now.
      const layers = ruleLayersOf(loadedSettings);
      gate.setLayers(layers);
      gate.setTrusted(approvalsTrustedFor(r, trustStore));
      for (const l of layers) if (l.trusted) out.push(...validateRules(l));
      // Providers: from /new (the desktop's own settings stay as started: the MCP servers are those).
      let models: ModelChoice[] | undefined;
      try {
        const next = await loadConfig(settings, settingsOrigins(loadedSettings));
        seenSecrets.addProviders(next.providers);
        out.push(...next.warnings);
        if (modelChoices(next).length) {
          config = { ...next, settings: config.settings };
          models = modelChoices(config);
        } else out.push("The reloaded settings leave no models; keeping the providers from before.");
      } catch (e) {
        out.push(`Couldn't reread the providers (${errText(e)}); keeping the ones from before.`);
      }
      // Commands, themes, keys: now. Instructions: the next session rereads them.
      const cmds = await readCommands(r);
      out.push(...cmds.warnings);
      // Agents: now. The open session looks its agent up again, so its rules are the reloaded ones
      // (a trusted project switched to safe settings must not keep its agents' allow rules).
      const ags = await readAgents(r);
      out.push(...ags.warnings);
      agents = ags.agents;
      if (latestSession) out.push(...latestSession.updateAgents(agents));
      const dw = checkDefaultAgent(agents, settings.default_agent).warning;
      if (dw) out.push(dw);
      const th = await loadThemes({ dataDir, folder: r.check.folder });
      themes = th.themes;
      out.push(...th.warnings);
      const p = pickTheme(settings.theme, themes, look.background);
      if (p.warning) out.push(p.warning);
      activeTheme = p.theme;
      previewTheme = undefined;
      if (isExplicitTheme(loadedSettings.sources.map((s) => s.settings.theme))) plainStatus = false;
      ascii = wantAsciiGlyphs(settings.tui?.ascii);
      const kb = resolveKeybinds(settings.keybinds, (w) => out.push(w));
      setMouse(mouseEnabled(settings.tui?.mouse, process.env));
      if (settings.shell?.program !== shellProgram) out.push("shell.program changes apply when ZeeChat restarts.");
      if (JSON.stringify(settings.mcp ?? {}) !== JSON.stringify(before.mcp ?? {})) out.push("MCP server changes apply when ZeeChat restarts.");
      redraw();
      return {
        notices: out.map(masked),
        summary: "Settings reloaded: permission rules, agents, commands, keys and the look apply now; providers, instructions and shell env from /new.",
        commands: cmds.commands,
        agents: ags.agents,
        ...(models ? { models } : {}),
        tui: {
          keybinds: kb,
          ...(settings.tui?.scroll_speed !== undefined ? { scrollSpeed: settings.tui.scroll_speed } : {}),
          mouse: mouseOn,
          timestamps: settings.tui?.timestamps ?? false,
          showThinking: settings.tui?.show_thinking ?? "collapsed",
          diffStyle: settings.tui?.diff_style ?? "unified",
          textWidth: settings.tui?.text_width ?? 100,
          statusWords: settings.tui?.status_words ?? true,
        },
      };
    },
  };

  // ---- /skills ----
  // One index and one installer for the run (the index cache and skills.json are shared), with
  // `skills.github_token` (your own file, `{env:}` only) and `skills.sources` as started. Turning a
  // skill on or off writes `skills.disabled` in your own file and takes the new list into
  // `settings` at once, so the `skill` tool refuses a turned-off skill from the next call.
  const skillToken = settings.skills?.github_token?.trim() || undefined;
  const skillIndex = new SkillIndex({ file: skillsIndexPath(dataDir), sources: settings.skills?.sources, ...(skillToken ? { token: skillToken } : {}) });
  const skillInstaller = new SkillInstaller({ dataDir, ...(skillToken ? { token: skillToken } : {}) });
  const skillsBackend: SkillsBackend = {
    index: skillIndex,
    installer: skillInstaller,
    load: () => loadSkillsSync(skillSource()),
    disabled: () => settings.skills?.disabled,
    setEnabled: skillToggler({
      userFile: globalSettingsPath(dataDir),
      // A project file (or a flag) can only add names (the lists are joined): turning one on here
      // says so when another file still lists it.
      disabledElsewhere: (name) =>
        loadedSettings.sources.find((s) => s.scope !== "global" && (s.settings.skills?.disabled ?? []).some((n) => String(n).toLowerCase() === name.toLowerCase()))?.path,
      onChange: (list) => {
        const withList = <T extends { skills?: typeof settings.skills }>(o: T, l: string[] | undefined): T => {
          const { disabled: _old, ...rest } = o.skills ?? {};
          const skills = l ? { ...rest, disabled: l } : rest;
          return { ...o, skills };
        };
        // The user's own source first, so /config shows it and a later merge agrees.
        const own = loadedSettings.sources.find((s) => s.scope === "global");
        if (own) own.settings = withList(own.settings, list);
        // In effect: the union of your new list and every other file's.
        const others = loadedSettings.sources.filter((s) => s.scope !== "global").map((s) => s.settings);
        settings = withList(settings, unionSkillsDisabled([list ? { skills: { disabled: list } } : {}, ...others]));
      },
    }),
  };

  // ---- /git ----
  // The same rule as the header's mark (gitTrusted, reworked on reload); credentials found in a
  // remote URL are masked from then on, on the screen and in every session's errors.
  const onSecret = (v: string) => {
    seenSecrets.add([v]);
    for (const s of sessions) s.addSecrets([v]);
  };
  const gitControl = {
    info: () => gitInfo(folder, { trusted: gitTrusted, onSecret }),
    check: (remote: { name: string; url: string }) => checkConnection(folder, remote, { trusted: gitTrusted, onSecret }),
    hasCredentialManager: () => findCredentialManager().then((p) => p !== undefined),
    shellFamily: shell.family,
  };

  // ---- the screen ----
  const tree = () => (
    <ThemeProvider theme={previewTheme ?? activeTheme} depth={look.depth} background={look.background} ascii={ascii} plainStatus={previewTheme ? false : plainStatus}>
      <App
        folder={folder}
        models={models}
        initialModel={initialModel}
        createSession={(m, agent) => createSession(m, undefined, agent)}
        agents={agents}
        sessions={sessionsControl}
        {...(initialEntries ? { initialEntries } : {})}
        prompts={prompts}
        contextLimit={contextLimit}
        onModelChange={(m) => void state.setLastModel(m).catch(() => {})}
        onExit={() => exitWith(0)}
        fallbackModel={loadedSettings.unreadable.length > 0 && args.model === undefined && initialModel === initial}
        notices={notices}
        laterNotices={laterNotices}
        mask={masked}
        permissions={{ list: () => gate.listRules(), remove: (r) => gate.removeStoredRule(r) }}
        {...(mcpControl ? { mcp: mcpControl, mcpRegistry } : {})}
        skills={skillsBackend}
        autoApprove={{ on: () => gate.autoApprove, trusted: () => gate.isTrustedFolder, set: (on) => gate.setAutoApprove(on) }}
        commands={commands}
        files={{ root: folder, host, hidden: (abs) => gate.readHidden(abs) }}
        gitStatus={() => gitStatus(folder, { trusted: gitTrusted })}
        git={gitControl}
        welcome={welcome}
        showThinking={startTui.show_thinking ?? "collapsed"}
        diffStyle={startTui.diff_style ?? "unified"}
        textWidth={startTui.text_width ?? 100}
        statusWords={startTui.status_words ?? true}
        keybinds={keybinds}
        {...(startTui.scroll_speed !== undefined ? { scrollSpeed: startTui.scroll_speed } : {})}
        mouse={mouseOn}
        timestamps={startTui.timestamps ?? false}
        theme={themeControl}
        config={configControl}
      />
    </ThemeProvider>
  );
  const startTui = settings.tui ?? {};
  const welcome = { providers: config.providers.filter((p) => p.origin === "settings").length, ...(mcpNames ? { mcp: mcpNames } : {}) };
  await yogaReady;
  if (exiting) return exiting;
  enterScreen();
  muteConsole();
  app = render(tree(), RENDER_OPTIONS);
  await app.waitUntilExit();
  return shutdown(0);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    leaveScreen();
    process.stderr.write(errLine(e));
    process.exit(1);
  },
);
