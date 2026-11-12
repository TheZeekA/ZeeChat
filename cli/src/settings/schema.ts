// The settings file's shape (`zeechat-terminal-settings.json`, spec "The settings file" → "Keys").
//
// One zod schema serves three uses: the loader validates each top-level key against `SettingsShape`
// (so one bad section does not drop the rest), `ZSettings` is the typed result, and
// cli/scripts/schema.mjs turns `settingsJsonSchema()` into the JSON Schema shipped for editors.
//
// Phase-2+ keys (`agents`, `lsp`, `formatter`, `plugins`, `snapshots`, `compaction.keep_tokens`,
// `compaction.buffer`) are typed here so the file validates, but nothing in phase 1 reads them.
// Their inner objects are non-strict so an option a later phase adds never warns today.

import { z } from "zod";

export const SETTINGS_FILE = "zeechat-terminal-settings.json";
export const DOT_SETTINGS = ".zeechat/settings.json";

export type Effect = "allow" | "ask" | "deny";

/** A positive number with a unit (the lookahead refuses all-zero values like "0s"). */
const DURATION_RE = /^(?=[^1-9]*[1-9])(\d+(?:\.\d+)?)(ms|s|m|h)$/;
/** The longest default shell timeout (matches the shell tool's MAX_TIMEOUT_MS). */
export const MAX_SHELL_TIMEOUT_MS = 600_000;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** `"30s"`, `"2m"`, `"1h"`, `"250ms"` or a number of milliseconds → milliseconds. */
export function durationMs(v: string | number): number {
  if (typeof v === "number") return v;
  const m = DURATION_RE.exec(v.trim());
  if (!m) throw new Error(`not a duration: ${v}`);
  return Math.round(Number(m[1]) * UNIT_MS[m[2]]);
}

/** A duration in the file; milliseconds in the parsed result. */
const duration = z
  .union([
    z.number().positive(),
    z.string().regex(DURATION_RE, { message: 'expected a positive duration like "30s", "2m", "1h" or a number of milliseconds' }),
  ])
  .transform((v) => durationMs(v))
  .meta({ description: 'A duration: "30s", "2m", "1h", or a number of milliseconds.' });

const effect = z.enum(["allow", "ask", "deny"]);
const stringMap = z.record(z.string(), z.string());
const command = z.array(z.string()).min(1);

/** The tools `permissions` can name (the loader warns about any other key, with a did-you-mean). */
export const PERMISSION_TOOLS = ["shell", "edit", "write", "read", "mcp", "fetch_url", "web_search"] as const;

/** Per tool: one effect for every use, or `pattern → effect` rules. */
const permissions = z
  .record(z.string(), z.union([effect, z.record(z.string(), effect)]))
  .meta({ description: 'Per tool ("shell", "edit", "write", "read", "mcp", "fetch_url", "web_search"): an effect for every use, or { "<pattern>": "allow" | "ask" | "deny" }.' });

const providerModel = z.union([
  z.string(),
  z.strictObject({ id: z.string(), name: z.string().optional(), tools: z.boolean().optional(), vision: z.boolean().optional().meta({ description: "The model can see images (@ image mentions are sent to it). Default false." }) }),
]);

const provider = z.strictObject({
  kind: z.enum(["openai", "openai-compatible", "anthropic", "gemini", "ollama", "llamacpp"]),
  name: z.string().optional(),
  base_url: z.string().optional(),
  api_key: z.string().optional().meta({ description: "Must be {env:NAME} or {file:path}; a key written in the file is refused." }),
  headers: stringMap.optional(),
  models: z.array(providerModel),
});

const customCommand = z.strictObject({
  description: z.string().optional(),
  template: z.string(),
  agent: z.string().optional(),
  model: z.string().optional(),
});

const agent = z.object({
  description: z.string().optional(),
  mode: z.enum(["primary", "subagent", "all"]).optional(),
  model: z.string().optional(),
  prompt: z.string().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  permissions: permissions.optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_steps: z.number().int().min(1).optional().meta({ description: "Tool rounds before the agent must answer." }),
});

const mcpServer = z.strictObject({
  command,
  env: stringMap.optional(),
  enabled: z.boolean().optional(),
  timeout: duration.optional(),
});

const lspServer = z.object({
  enabled: z.boolean().optional(),
  command: command.optional(),
  extensions: z.array(z.string()).optional(),
  root_markers: z.array(z.string()).optional(),
});

const formatter = z.object({
  enabled: z.boolean().optional(),
  command: command.optional(),
  extensions: z.array(z.string()).optional(),
});

const plugin = z.union([z.string(), z.object({ path: z.string(), options: z.record(z.string(), z.unknown()).optional() })]);

/** Every top-level key; each one is validated on its own by the loader. */
export const SettingsShape = {
  $schema: z.string().optional(),
  model: z.string().optional().meta({ description: "<provider name or id>/<model id>" }),
  small_model: z.string().optional().meta({ description: "Model for summaries, session titles and the explore sub-agent." }),
  default_agent: z.string().optional().meta({ description: "build | plan | <custom agent>" }),
  disabled_providers: z.array(z.string()).optional().meta({ description: "Desktop providers to hide, by name or id." }),
  providers: z.record(z.string(), provider).optional().meta({ description: "Extra providers for the terminal only." }),
  instructions: z.array(z.string()).optional().meta({ description: "Extra instruction files (globs allowed), relative to the folder." }),
  permissions: permissions.optional(),
  commands: z.record(z.string(), customCommand).optional().meta({ description: "Custom slash commands." }),
  agents: z.record(z.string(), agent).optional(),
  shell: z
    .strictObject({
      program: z.string().optional().meta({ description: "pwsh | powershell | cmd | <path to exe>" }),
      timeout: duration.optional().meta({ description: "Default per command; at most 10m (larger values are clamped)." }),
      env: stringMap.optional(),
    })
    .optional(),
  mcp: z
    .strictObject({
      servers: z.record(z.string(), mcpServer).optional(),
      disabled: z.array(z.string()).optional().meta({ description: "Desktop MCP servers to hide, by id or name." }),
    })
    .optional(),
  skills: z
    .strictObject({
      sources: z.array(z.string()).optional().meta({ description: "Extra skill repositories (GitHub) /skills searches." }),
      github_token: z.string().optional().meta({ description: "GitHub token for /skills (higher rate limits); use {env:NAME}. Treated as a secret." }),
      disabled: z.array(z.string()).optional().meta({ description: "Skills to turn off, by name. Applies at once to the skill tool, from /new to the prompt." }),
    })
    .optional(),
  lsp: z.record(z.string(), lspServer).optional(),
  formatter: z.record(z.string(), formatter).optional(),
  plugins: z.array(plugin).optional(),
  compaction: z
    .object({
      auto: z.boolean().optional(),
      keep_tokens: z.number().int().nonnegative().optional(),
      buffer: z.union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d+)?%$/)]).optional(),
    })
    .optional(),
  tool_output: z
    .strictObject({
      max_lines: z.number().int().positive().optional(),
      max_bytes: z.number().int().positive().optional(),
    })
    .optional(),
  snapshots: z.boolean().optional(),
  sessions: z
    .strictObject({
      keep_days: z.number().int().min(1).optional().meta({ description: "Sessions not updated for this many days are deleted at start (default 90)." }),
    })
    .optional(),
  theme: z.string().optional().meta({ description: "scarlet, ember, ocean, forest, graphite, paper, high-contrast, terminal, auto, or a custom theme." }),
  tui: z
    .strictObject({
      mouse: z.boolean().optional(),
      scroll_speed: z.number().positive().optional(),
      show_thinking: z.enum(["collapsed", "expanded", "hidden"]).optional(),
      diff_style: z.enum(["unified", "split"]).optional(),
      timestamps: z.boolean().optional(),
      text_width: z.number().int().min(0).optional().meta({ description: "Columns answers wrap at on wide screens (default 100; 0 uses the whole width)." }),
      status_words: z.union([z.boolean(), z.array(z.string())]).optional().meta({ description: "The working line: true (default) animates a spinner, a changing friendly word and the elapsed time; false shows plain static text; a list of strings uses your own words (up to 40 characters each)." }),
      ascii: z.boolean().optional().meta({ description: "Draw only ASCII symbols (for console fonts without ◆ ● ✓ 📎 …). Default: on in legacy consoles." }),
    })
    .optional(),
  keybinds: z
    .strictObject({
      submit: z.string().optional(),
      newline: z.string().optional(),
      stop: z.string().optional(),
      agent_cycle: z.string().optional(),
      details: z.string().optional(),
      sessions: z.string().optional(),
      undo: z.string().optional(),
    })
    .optional(),
} as const;

export const Settings = z.strictObject(SettingsShape);

/** Entry schemas of the named records, so the loader can drop one bad entry and keep the rest. */
export const ENTRY_SCHEMAS = {
  providers: provider,
  commands: customCommand,
  agents: agent,
  lsp: lspServer,
  formatter,
} as const;
export const MCP_SERVER_SCHEMA = mcpServer;
/** Parsed settings: every key optional, durations in milliseconds. */
export type ZSettings = z.output<typeof Settings>;
/** Settings as written in the file (durations may be strings). */
export type ZSettingsInput = z.input<typeof Settings>;

/** Built-in defaults: the lowest layer. Only keys whose default is a fixed value. */
export const DEFAULTS: ZSettings = {
  theme: "auto",
  snapshots: true,
  compaction: { auto: true },
  tui: { show_thinking: "collapsed", diff_style: "unified", timestamps: false },
};

/** The JSON Schema (draft 2020-12) for editors, describing the file as written. */
export function settingsJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(Settings, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  return {
    $schema: schema.$schema,
    title: "ZeeChat terminal settings",
    description: "Settings for ZeeChat in the terminal (zeechat-terminal-settings.json or .zeechat/settings.json). JSON with comments.",
    ...schema,
  };
}
