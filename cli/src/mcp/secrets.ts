// Terminal MCP secrets (spec call 10): stored in Windows Credential Manager by zeechat-host as
// `zeechat-cli-mcp:<server>:<VAR>` (the host refuses any other name), referenced from the user's
// settings file as `{secret:VAR}` inside `mcp.servers.<server>.env`, and resolved only when that
// server starts. Values are never logged, shown or written to a file; callers add the resolved
// values to the session's secret set so anything echoing them is masked.

import { invoke } from "@tauri-apps/api/core";
import { secrets, toAppError } from "../../../src/engine/ipc";
import { SECRET_VAR, WHOLE_SECRET } from "../settings/substitute";

export const CLI_SECRET_PREFIX = "zeechat-cli-mcp:";
/**
 * Largest value Windows Credential Manager holds for us, in UTF-16 code units (the keyring crate
 * stores UTF-16, and a credential blob is at most 2560 bytes).
 */
export const MAX_SECRET_CHARS = 1280;
export const TOO_LONG = `Too long to store in Windows Credential Manager (max ${MAX_SECRET_CHARS} characters).`;
const SECRET_TEXT = /\{secret:/i;

/** Credential Manager names are case-insensitive, so the server's name is lower-cased. */
export const cliSecretKey = (server: string, name: string) => `${CLI_SECRET_PREFIX}${server.toLowerCase()}:${name}`;

export class MissingSecretError extends Error {
  constructor(
    readonly variable: string,
    server?: string,
  ) {
    super(
      `Missing secret ${variable}; remove and reinstall the server in /mcp, or add the Windows credential ${CLI_SECRET_PREFIX}${server === undefined ? "<server>" : server.toLowerCase()}:${variable}`,
    );
    this.name = "MissingSecretError";
  }
}

/**
 * The `{secret:}` variables a server's env names, in order, once each. Only a value that is
 * exactly one placeholder counts (the settings loader empties every other form).
 */
export function secretVars(env: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const v of Object.values(env ?? {})) {
    const m = WHOLE_SECRET.exec(v);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** The env with every `{secret:}` value emptied (a server whose secrets must not be used). */
export function stripSecretEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, SECRET_TEXT.test(v) ? "" : v]));
}

export type SecretReader = (key: string) => Promise<string | null>;

const readStored: SecretReader = (key) => secrets.get(key);

/**
 * The server's env with every `{secret:VAR}` value replaced by its stored value, and the values
 * used (for the mask set). A missing or empty value is a `MissingSecretError` and an invalid name
 * an error saying so: the server is not started. Any other `{secret:` text is refused too.
 */
export async function resolveSecretEnv(
  server: string,
  env: Record<string, string>,
  get: SecretReader = readStored,
): Promise<{ env: Record<string, string>; values: string[] }> {
  for (const [k, v] of Object.entries(env)) {
    if (!SECRET_TEXT.test(v)) continue;
    const m = WHOLE_SECRET.exec(v);
    if (!m) throw new Error(`${k}: a {secret:} placeholder must be the whole value`);
    if (!SECRET_VAR.test(m[1])) throw new Error(`Invalid secret name "${m[1]}" (letters, digits and _)`);
  }
  const names = secretVars(env);
  if (names.length === 0) return { env: { ...env }, values: [] };
  const found = new Map<string, string>();
  for (const name of names) {
    const v = await get(cliSecretKey(server, name));
    if (!v) throw new MissingSecretError(name, server);
    found.set(name, v);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const m = WHOLE_SECRET.exec(v);
    out[k] = m ? found.get(m[1])! : v;
  }
  return { env: out, values: [...found.values()] };
}

function checkName(name: string): void {
  if (!SECRET_VAR.test(name)) throw new Error(`"${name}" is not a valid secret name (letters, digits and _)`);
}

/** Stores a value as `zeechat-cli-mcp:<server>:<name>` through the host. */
export async function setCliSecret(server: string, name: string, value: string): Promise<void> {
  checkName(name);
  if (value.length > MAX_SECRET_CHARS) throw new Error(TOO_LONG);
  try {
    await invoke<void>("set_cli_secret", { key: cliSecretKey(server, name), value });
  } catch (e) {
    throw toAppError(e);
  }
}

/** Deletes `zeechat-cli-mcp:<server>:<name>` (a missing entry is not an error). */
export async function deleteCliSecret(server: string, name: string): Promise<void> {
  checkName(name);
  try {
    await invoke<void>("delete_cli_secret", { key: cliSecretKey(server, name) });
  } catch (e) {
    throw toAppError(e);
  }
}
