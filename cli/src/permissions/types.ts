// The permission gate as the tools see it. Task 10's `Gate` implements this; tests use a fake.

export type Decision = { kind: "allow" } | { kind: "deny"; reason?: string };

export interface PermissionGate {
  /** An edit or write; `diff` is a unified diff (or the full content of a new file). */
  askEdit(path: string, diff: string): Promise<Decision>;
  askShell(command: string): Promise<Decision>;
  /** Any tool touching a path outside the project folder, reads included. */
  askOutside(tool: string, path: string): Promise<Decision>;
  askMcp(tool: string, args: unknown): Promise<Decision>;
}

/** The tool result sent to the model when the user declines. */
export function denialText(d: { reason?: string }): string {
  const reason = d.reason?.trim();
  return reason ? `The user declined this action. Reason: ${reason}` : "The user declined this action.";
}
