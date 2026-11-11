// The header's git segment: the branch and whether the working tree has changes, from
// `git status --porcelain=v1 -b`. Read-only and not the model's doing, so it runs git directly
// (no shell, no permission prompt), hidden, with a 2 s limit; anything unexpected means no segment.

import { spawn } from "node:child_process";

export interface GitInfo {
  branch: string;
  dirty: boolean;
}

const TIMEOUT_MS = 2000;

/** Runs `git <args>` in `folder`: its stdout, or a rejection (non-zero exit, no git, timeout). */
export function runGit(folder: string, args: string[], timeoutMs = TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      f();
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd: folder,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        // Never ask for anything: status doesn't, but no prompt may ever block the screen.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error("git timed out")));
      child.kill();
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (out.length < 1_000_000) out += d;
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code) => finish(() => (code === 0 ? resolve(out) : reject(new Error(`git exited with ${code}`)))));
  });
}

/** `## main...origin/main [ahead 1]` → `main`; `## HEAD (no branch)` → `HEAD`; `## No commits yet on x` → `x`. */
function branchOf(header: string): string {
  const h = header.replace(/^## /, "");
  const initial = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(h);
  if (initial) return initial[1];
  if (h.startsWith("HEAD (no branch)")) return "HEAD";
  return h.split("...")[0].split(" ")[0];
}

/** The branch and dirty flag of the repository holding `folder`; undefined when not a repo or no git. */
export async function gitStatus(folder: string, run: (args: string[]) => Promise<string> = (a) => runGit(folder, a)): Promise<GitInfo | undefined> {
  let out: string;
  try {
    out = await run(["status", "--porcelain=v1", "-b"]);
  } catch {
    return undefined;
  }
  const lines = out.split(/\r?\n/).filter((l) => l !== "");
  if (!lines.length || !lines[0].startsWith("## ")) return undefined;
  const branch = branchOf(lines[0]);
  if (!branch) return undefined;
  return { branch, dirty: lines.length > 1 };
}
