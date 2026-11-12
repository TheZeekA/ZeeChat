// Terminal MCP secrets (spec call 10): stored in Windows Credential Manager by zeechat-host as
// `zeechat-cli-mcp:<server>:<VAR>` (the host refuses any other name), referenced from the user's
// settings file as `{secret:VAR}` inside `mcp.servers.<server>.env`, and resolved only when that
// server starts. Values are never logged, shown or written to a file; callers add the resolved
// values to the session's secret set so anything echoing them is masked.

import { invoke } from "@tauri-apps/api/core";
import { secrets, toAppError } from "../../../src/engine/ipc";
import { SECRET_VAR } from "../settings/substitute";

export const CLI_SECRET_PREFIX = "zeechat-cli-mcp:";
/** Largest value the host stores, in bytes (UTF-8). */
export const MAX_SECRET_BYTES = 4096;
/** Every `{secret:...}` placeholder, valid name or not. */
const SECRET_PLACEHOLDER = /\{secret:([^{}]*)\}/g;

export const cliSecretKey = (server: string, name: string) => `${CLI_SECRET_PREFIX}${server}:${name}`;

export class MissingSecretError extends Error {
  constructor(readonly variable: string) {
    super(`Missing secret ${variable}; set it in /mcp`);
    this.name = "MissingSecretError";
  }
}

/** The `{secret:}` variables a server's env names, in order, once each. */
export function secretVars(env: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const v of Object.values(env ?? {})) {
    for (const m of v.matchAll(SECRET_PLACEHOLDER)) {
      const name = m[1].trim();
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

export type SecretReader = (key: string) => Promise<string | null>;

const readStored: SecretReader = (key) => secrets.get(key);

/**
 * The server's env with every `{secret:VAR}` replaced by its stored value, and the values used
 * (for the mask set). A missing or empty value is a `MissingSecretError`: the server is not started.
 */
export async function resolveSecretEnv(
  server: string,
  env: Record<string, string>,
  get: SecretReader = readStored,
): Promise<{ env: Record<string, string>; values: string[] }> {
  const names = secretVars(env);
  if (names.length === 0) return { env: { ...env }, values: [] };
  const found = new Map<string, string>();
  for (const name of names) {
    const v = SECRET_VAR.test(name) ? await get(cliSecretKey(server, name)) : null;
    if (!v) throw new MissingSecretError(name);
    found.set(name, v);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = v.replace(SECRET_PLACEHOLDER, (_, name: string) => found.get(name.trim()) ?? "");
  return { env: out, values: [...found.values()] };
}

function checkName(name: string): void {
  if (!SECRET_VAR.test(name)) throw new Error(`"${name}" is not a valid secret name (letters, digits and _)`);
}

/** Stores a value as `zeechat-cli-mcp:<server>:<name>` through the host. */
export async function setCliSecret(server: string, name: string, value: string): Promise<void> {
  checkName(name);
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) throw new Error("A secret can be at most 4 KB.");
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
