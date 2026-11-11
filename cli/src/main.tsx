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
import { startMcp, stopMcp } from "./agent/mcp";
import { AgentSession } from "./agent/session";
import { parseArgs, USAGE } from "./args";
import { loadConfig, type LoadedConfig } from "./config/load";
import { agentConvParams, pickModel } from "./config/model";
import { CliState, type ModelRef } from "./config/state";
import { HostClient, hostExePath, type HostError } from "./host/client";
import { Gate } from "./permissions/gate";
import { PermissionStore } from "./permissions/store";
import { loadSettings } from "./settings/load";
import { setHost } from "./shim/core";
import { detectShell } from "./tools/shell";
import { checkTrust, effectiveSettings, type TrustCheck } from "./trust/apply";
import { openInEditor } from "./trust/open";
import { TrustStore } from "./trust/store";
import { App, type ModelChoice } from "./ui/App";
import { PromptBridge } from "./ui/promptBridge";
import { RENDER_OPTIONS } from "./ui/renderOptions";
import { TrustScreen } from "./ui/TrustScreen";

const REINSTALL = "Reinstall ZeeChat if this keeps happening.";
/** Longest wait on exit for the session, the MCP servers and the backend to stop. */
const EXIT_TIMEOUT_MS = 6000;

const errText = (e: unknown) =>
  e instanceof Error ? e.message : typeof e === "object" && e && typeof (e as HostError).message === "string" ? (e as HostError).message : String(e);

const delay = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

// ---- the terminal's modes ----

const MOUSE = process.env.ZEECHAT_MOUSE !== "0";
let screenOn = false;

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
  writeNow("\x1b[?1049h\x1b[2J\x1b[H\x1b[?2004h" + (MOUSE ? "\x1b[?1000h\x1b[?1006h" : ""));
}

/** Restores the terminal (safe to call any number of times, from any exit path). */
function leaveScreen(): void {
  if (!screenOn) return;
  screenOn = false;
  writeNow((MOUSE ? "\x1b[?1006l\x1b[?1000l" : "") + "\x1b[?2004l\x1b[?1049l\x1b[?25h");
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

function modelChoices(config: LoadedConfig): ModelChoice[] {
  return config.providers.flatMap(({ cfg }) =>
    cfg.models.map((m) => ({ ref: { providerId: cfg.id, modelId: m.id }, label: m.label || m.id, provider: cfg.name || cfg.id })),
  );
}

/**
 * Shows the trust screen until the user trusts the folder, picks safe settings, or presses Ctrl+C.
 * "Show the file" opens the editor and keeps the screen up.
 */
function askTrust(check: TrustCheck): Promise<"trust" | "safe" | "cancel"> {
  return new Promise((resolve) => {
    let screen: Instance | undefined;
    const done = (c: "trust" | "safe" | "cancel") => {
      try {
        screen?.unmount();
      } catch {
        // already gone
      }
      writeNow("\x1b[2J\x1b[H");
      resolve(c);
    };
    screen = render(
      <TrustScreen
        parts={check.parts}
        changed={check.status === "changed" ? check.changed : undefined}
        file={check.file}
        width={Math.max(40, process.stdout.columns || 80)}
        onChoice={(c) => (c === "show" ? openInEditor(check.file) : done(c))}
        onCancel={() => done("cancel")}
      />,
      RENDER_OPTIONS,
    );
  });
}

/** `--check-settings`: the settings files' warnings and the folder's trust status, then exit. */
async function checkSettings(folder: string): Promise<number> {
  let host: HostClient;
  try {
    host = HostClient.start(hostExePath());
    setHost(host);
  } catch (e) {
    process.stderr.write(`zeechat: ${errText(e)}\n`);
    return 1;
  }
  try {
    const dataDir = await host.invoke<string>("app_data_dir");
    const loaded = await loadSettings({ folder, dataDir });
    for (const s of loaded.sources) process.stdout.write(`settings (${s.scope}): ${s.path}\n`);
    if (loaded.sources.length === 0) process.stdout.write("settings: no settings files\n");
    for (const w of loaded.warnings) process.stderr.write(`${w}\n`);
    const store = new TrustStore(path.join(dataDir, "cli", "trust.json"));
    await store.load();
    const check = await checkTrust(loaded, folder, store);
    process.stdout.write(`trust: ${check.status} (${check.parts.length} part(s) that can run programs)\n`);
    for (const p of check.parts) process.stdout.write(`  • ${p.label}\n`);
    process.stdout.write(`theme: ${String(effectiveSettings(loaded, check.status === "trusted").theme)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`zeechat: ${errText(e)}\n`);
    return 1;
  } finally {
    await Promise.race([host.stop().catch(() => {}), delay(3000)]);
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.kind === "version") {
    process.stdout.write(`zeechat ${__ZEECHAT_VERSION__}\n`);
    return 0;
  }
  if (args.kind === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.kind === "error") {
    process.stderr.write(`zeechat: ${args.message}\nRun zeechat --help for the options.\n`);
    return 2;
  }
  const folder = process.cwd();
  if (args.kind === "check-settings") return checkSettings(folder);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("zeechat needs an interactive terminal.\n");
    return 2;
  }

  // ---- the backend ----
  let host: HostClient;
  let dataDir: string;
  try {
    host = HostClient.start(hostExePath());
    setHost(host);
    dataDir = await host.invoke<string>("app_data_dir");
  } catch (e) {
    process.stderr.write(`zeechat: ${errText(e)}\n${REINSTALL}\n`);
    return 1;
  }
  const quit = async (code: number, message: string) => {
    leaveScreen();
    process.stderr.write(message + "\n");
    await Promise.race([host.stop().catch(() => {}), delay(3000)]);
    return code;
  };

  // ---- the settings files and folder trust (before anything from them can run) ----
  const loadedSettings = await loadSettings({ folder, dataDir, flags: { model: args.model } });
  const trustNotices: string[] = [];
  const trustStore = new TrustStore(path.join(dataDir, "cli", "trust.json"));
  try {
    await trustStore.load();
  } catch (e) {
    trustNotices.push(`Couldn't read the trusted folders (${errText(e)}); this folder is not trusted this session.`);
  }
  const trust = await checkTrust(loadedSettings, folder, trustStore);
  let trusted = trust.status === "trusted";
  if (!trusted) {
    await yogaReady;
    enterScreen();
    muteConsole();
    const choice = await askTrust(trust);
    if (choice === "cancel") return quit(130, "zeechat: stopped at the trust screen; nothing from the folder's settings was used.");
    if (choice === "trust") {
      trusted = true;
      try {
        await trustStore.trust(trust.folder, trust.parts);
      } catch (e) {
        trustNotices.push(`Couldn't save the trust for this folder (${errText(e)}); it applies this session only.`);
      }
    } else {
      trustNotices.push(`Using safe settings only from ${trust.file}: its allow rules, MCP servers, shell program and env, providers and command agents are skipped.`);
    }
  }
  // Global file + project file (whole if trusted, else its safe settings) + flags. Later tasks hand
  // this to the permission gate, loadConfig and the session; nothing reads `loadedSettings.settings`.
  const settings = effectiveSettings(loadedSettings, trusted);
  void settings;

  // ---- settings, providers and the model ----
  let config: LoadedConfig & { warnings: string[] };
  try {
    config = await loadConfig();
  } catch (e) {
    return quit(1, `zeechat: couldn't read ZeeChat's settings: ${errText(e)}\n${REINSTALL}`);
  }
  const models = modelChoices(config);
  if (models.length === 0) {
    return quit(1, [...loadedSettings.warnings, "No models found. Open the ZeeChat app and add a provider first."].join("\n"));
  }
  const state = new CliState(dataDir);
  await state.load();
  const initial = pickModel(config, state, args.model);
  if (!initial) {
    const some = models.slice(0, 5).map((m) => `  ${m.provider}/${m.ref.modelId}`);
    return quit(2, `zeechat: no model "${args.model}". Use --model <provider>/<model>, for example:\n${some.join("\n")}`);
  }
  void state.setLastModel(initial).catch(() => {});

  const notices = [...loadedSettings.warnings, ...trustNotices, ...config.warnings];
  const store = new PermissionStore(path.join(dataDir, "cli", "permissions.json"));
  try {
    await store.load();
  } catch (e) {
    notices.push(`Couldn't read the saved shell permissions (${errText(e)}); none apply this session.`);
  }
  const shell = await detectShell();
  const prompts = new PromptBridge();
  const gate = new Gate(folder, store, prompts.ask);

  const sessions = new Set<AgentSession>();
  const createSession = (model: ModelRef) => {
    const s = new AgentSession({ folder, config, host, gate, shell, model, dataDir });
    sessions.add(s);
    return s;
  };
  const contextLimit = (m: ModelRef) => {
    const p = config.providers.find((x) => x.cfg.id === m.providerId)?.cfg;
    if (!p) return undefined;
    const params = agentConvParams(p, m.modelId, config.settings);
    return contextLimitFor(p, m.modelId, config.settings, params ? { params } : undefined);
  };
  // ---- exit paths (registered before MCP servers start, so even an early Ctrl+C stops them) ----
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
      if (message) process.stderr.write(message + "\n");
      const cleanup = (async () => {
        await Promise.all([...sessions].map((s) => s.dispose().catch(() => {})));
        await stopMcp(config).catch(() => {});
        await host.stop().catch(() => {});
      })();
      await Promise.race([cleanup, delay(EXIT_TIMEOUT_MS)]);
      return code;
    })();
    return exiting;
  };
  const exitWith = (code: number, message?: string) => void shutdown(code, message).then((c) => process.exit(c));

  process.on("exit", leaveScreen);
  process.on("SIGINT", () => exitWith(130));
  process.on("SIGBREAK", () => exitWith(130));
  process.on("SIGHUP", () => exitWith(129));
  const crash = (e: unknown) => {
    leaveScreen();
    exitWith(1, `zeechat: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  host.on("fatal", (p) => exitWith(1, `zeechat: ${(p as { message?: string })?.message ?? "the backend stopped"}\n${REINSTALL}`));

  const laterNotices = (config.settings.mcpServers ?? []).some((s) => s.enabled)
    ? startMcp(config).then((r) => r.errors.map((e) => `An MCP server didn't start: ${e}`))
    : undefined;

  // ---- the screen ----
  await yogaReady;
  if (exiting) return exiting;
  enterScreen();
  muteConsole();
  app = render(
    <App
      folder={folder}
      models={models}
      initialModel={initial}
      createSession={createSession}
      prompts={prompts}
      contextLimit={contextLimit}
      onModelChange={(m) => void state.setLastModel(m).catch(() => {})}
      onExit={() => exitWith(0)}
      notices={notices}
      laterNotices={laterNotices}
    />,
    RENDER_OPTIONS,
  );
  await app.waitUntilExit();
  return shutdown(0);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    leaveScreen();
    process.stderr.write(`zeechat: ${errText(e)}\n`);
    process.exit(1);
  },
);
