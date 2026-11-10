// Shared bits of the file tools.

import type { HostClient } from "../host/client";
import type { PermissionGate } from "../permissions/types";

export interface FileToolDeps {
  /** The project folder (where `zeechat` was started). */
  root: string;
  host: Pick<HostClient, "invoke">;
  permissions: PermissionGate;
}

/** A string argument, or undefined when absent / not a string. */
export const strArg = (args: Record<string, unknown>, k: string): string | undefined =>
  typeof args[k] === "string" ? (args[k] as string) : undefined;

/** A positive integer argument, or undefined. */
export const intArg = (args: Record<string, unknown>, k: string): number | undefined => {
  const v = args[k];
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;
};

/** The message of a thrown Error, Node error or host `{kind, message}`. */
export function errMessage(e: unknown): string {
  const err = e as NodeJS.ErrnoException & { kind?: string };
  if (err?.code === "ENOENT") return "file or folder not found";
  if (err?.code === "EISDIR") return "is a folder, not a file";
  if (err?.code === "EACCES" || err?.code === "EPERM") return "permission denied";
  if (typeof err?.message === "string") return err.message;
  return String(e);
}
