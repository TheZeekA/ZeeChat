// Shared bits of the file tools.

import type { HostClient } from "../host/client";
import type { PermissionGate } from "../permissions/types";
import type { ZSettings } from "../settings/schema";
import type { SnapshotRecorder } from "../snapshots/recorder";

/** How much tool output reaches the model (settings `tool_output`; spec "Context and compaction"). */
export interface OutputCaps {
  /** Lines `read` returns when no `limit` is given. */
  maxLines: number;
  /** Bytes of one `read` result. */
  maxBytes: number;
  /** Characters of shell output kept (start and end) before the middle is elided. */
  shellChars: number;
}

/** Round 1's caps, used when `tool_output` leaves a value unset. */
export const DEFAULT_OUTPUT_CAPS: OutputCaps = { maxLines: 2000, maxBytes: 256 * 1024, shellChars: 30_000 };
export const MAX_OUTPUT_LINES = 20_000;
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The caps from settings `tool_output`, clamped (max_lines ≤ 20000, max_bytes ≤ 1 MB; bytes → shell chars 1:1). */
export function outputCaps(t: ZSettings["tool_output"] | undefined): OutputCaps {
  const caps = { ...DEFAULT_OUTPUT_CAPS };
  if (t?.max_lines !== undefined) caps.maxLines = Math.min(MAX_OUTPUT_LINES, t.max_lines);
  if (t?.max_bytes !== undefined) caps.maxBytes = caps.shellChars = Math.min(MAX_OUTPUT_BYTES, t.max_bytes);
  return caps;
}

export interface FileToolDeps {
  /** The project folder (where `zeechat` was started). */
  root: string;
  host: Pick<HostClient, "invoke">;
  permissions: PermissionGate;
  /** Output limits (default: round 1's). */
  caps?: OutputCaps;
  /** Undo snapshots: edit and write record each file they change. */
  recorder?: SnapshotRecorder;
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
