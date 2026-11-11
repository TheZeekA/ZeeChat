import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import {
  NO_GCM_TEXT,
  PLAN_REFUSAL,
  SSH_SIGN_IN_TEXT,
  connectCommand,
  psQuote,
  quoteProblem,
  shellQuote,
  pushCommand,
  reconnectPlan,
  userCommands,
  validateRemoteUrl,
  validateUserField,
} from "../git/actions";
import { REFUSED_TEXT, type GitPanelInfo } from "../git/info";
import { BUILTIN_THEMES } from "../theme/builtin";
import { ThemeProvider } from "../theme/context";
import { GitView } from "./GitView";
import { tick } from "./testkit";

const full: GitPanelInfo = {
  kind: "repo",
  top: "C:\\code\\ZeeChat",
  branch: "main",
  upstream: "origin/main",
  ahead: 2,
  behind: 1,
  remotes: [{ name: "origin", url: "https://github.com/TheZeekA/ZeeChat" }],
  changes: { staged: 1, unstaged: 3, untracked: 2 },
  lastCommit: { hash7: "a1b2c3d", subject: "fix: the thing", age: "2h ago" },
  user: { name: "ZeeKa", email: "zee@example.com", scope: "global" },
};

const show = (info: GitPanelInfo | undefined, extra: Partial<Parameters<typeof GitView>[0]> = {}) => {
  const onAction = vi.fn();
  const onClose = vi.fn();
  const r = render(<GitView info={info} width={100} onAction={onAction} onClose={onClose} {...extra} />);
  return { ...r, onAction, onClose };
};

const type = async (stdin: { write(s: string): void }, ...keys: string[]) => {
  for (const k of keys) {
    stdin.write(k);
    await tick(15);
  }
  await tick();
};

describe("GitView rows", () => {
  it("shows branch, upstream, remote, changes, last commit, user and the keys", () => {
    const f = show(full).lastFrame() ?? "";
    expect(f).toContain("Git");
    expect(f).toMatch(/Branch\s+main\s+↑2 ↓1\s+\(origin\/main\)/);
    expect(f).toMatch(/Remote\s+origin\s+https:\/\/github\.com\/TheZeekA\/ZeeChat/);
    expect(f).toMatch(/Changes\s+3 changed · 1 staged · 2 untracked/);
    expect(f).toMatch(/Last\s+a1b2c3d\s+fix: the thing \(2h ago\)/);
    expect(f).toMatch(/You\s+ZeeKa <zee@example\.com>\s+\(global\)/);
    expect(f).toContain("c commit · p push · l pull · r change origin · u name/email · k check connection");
    expect(f).toContain("s sign in again · Esc close");
  });

  it("unknown rows, a clean tree, no commits and no remote", () => {
    const f = show({ kind: "repo", top: "C:\\x", branch: "main", remotes: [], changes: { staged: 0, unstaged: 0, untracked: 0 }, lastCommit: null }).lastFrame() ?? "";
    expect(f).toMatch(/Changes\s+clean/);
    expect(f).toMatch(/Last\s+no commits yet/);
    expect(f).toMatch(/Remote\s+none/);
    expect(f).toMatch(/You\s+unknown/);
    expect(f).not.toContain("c commit");
    expect(f).not.toContain("k check");
  });

  it("not a repository offers i; refused shows the message and no actions; loading", () => {
    expect(show({ kind: "none", folder: "C:\\x" }).lastFrame()).toContain("i start a repository");
    const refused = show({ kind: "refused", folder: "C:\\x", reason: "you chose safe settings for this folder" }).lastFrame() ?? "";
    expect(refused).toContain(REFUSED_TEXT);
    expect(refused).not.toContain("u name/email");
    expect(show(undefined).lastFrame()).toContain("Reading the repository");
  });

  it("ASCII glyphs for ahead/behind", () => {
    const theme = BUILTIN_THEMES[0];
    const f =
      render(
        <ThemeProvider theme={theme} depth={16} background="dark" ascii>
          <GitView info={full} width={100} onAction={() => {}} onClose={() => {}} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(f).toMatch(/Branch\s+main\s+\^2 v1\s+\(origin\/main\)/);
    expect(f).not.toContain("↑");
  });
});

describe("GitView keys", () => {
  it("c, p, l, k, s send their actions; Esc closes", async () => {
    for (const [key, kind] of [["c", "commit"], ["p", "push"], ["l", "pull"], ["k", "check"], ["s", "reconnect"]] as const) {
      const { stdin, onAction } = show(full);
      await tick(10);
      await type(stdin, key);
      expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ kind }));
    }
    const { stdin, onClose } = show(full);
    await tick(10);
    await type(stdin, "\x1b");
    expect(onClose).toHaveBeenCalled();
  });

  it("plan mode refuses changing actions but allows the check", async () => {
    const { stdin, onAction, lastFrame } = show(full, { plan: true });
    await tick(10);
    for (const k of ["c", "p", "l", "r", "u", "s"]) await type(stdin, k);
    expect(onAction).not.toHaveBeenCalled();
    expect(lastFrame()).toContain(PLAN_REFUSAL);
    await type(stdin, "k");
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: "check" }));
  });

  it("busy: actions wait (the check still runs)", async () => {
    const { stdin, onAction, lastFrame } = show(full, { busy: true });
    await tick(10);
    await type(stdin, "c");
    expect(onAction).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("A reply is still running");
  });

  it("r asks for a URL, validates it, then connects", async () => {
    const { stdin, onAction, lastFrame } = show({ ...full, remotes: [] });
    await tick(10);
    await type(stdin, "r");
    expect(lastFrame()).toContain("Repository URL (git remote add origin)");
    await type(stdin, "not a url", "\r");
    expect(onAction).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("can't have spaces");
    await type(stdin, ...Array<string>(9).fill("\x7f")); // rub it out
    await type(stdin, "git@github.com:me/repo.git", "\r");
    expect(onAction).toHaveBeenCalledWith({ kind: "connect", url: "git@github.com:me/repo.git" });
  });

  it("r with an origin says it changes origin's URL", async () => {
    const { stdin, lastFrame } = show(full);
    await tick(10);
    await type(stdin, "r");
    expect(lastFrame()).toContain("New URL for origin (git remote set-url)");
  });

  it("u asks name, email, then this repository or global", async () => {
    const { stdin, onAction, lastFrame } = show({ ...full, user: { scope: "unset" } });
    await tick(10);
    await type(stdin, "u", "O'Brien", "\r");
    expect(lastFrame()).toContain("Your email");
    await type(stdin, "not-an-email", "\r");
    expect(lastFrame()).toContain("doesn't look like an email");
    await type(stdin, ...Array<string>(12).fill("\x7f"));
    await type(stdin, "ob@example.com", "\r");
    expect(lastFrame()).toContain("this repository or all repositories (global)");
    await type(stdin, "g");
    expect(onAction).toHaveBeenCalledWith({ kind: "user", name: "O'Brien", email: "ob@example.com", global: true });
  });

  it("outside a repository, u sets the global name and email; i starts one", async () => {
    const none: GitPanelInfo = { kind: "none", folder: "C:\\x" };
    const a = show(none);
    await tick(10);
    await type(a.stdin, "u", "Me", "\r", "me@x.io", "\r");
    expect(a.onAction).toHaveBeenCalledWith({ kind: "user", name: "Me", email: "me@x.io", global: true });
    const b = show(none);
    await tick(10);
    await type(b.stdin, "i");
    expect(b.onAction).toHaveBeenCalledWith({ kind: "init" });
  });

  it("the .gitignore offer: y sends it, n closes", async () => {
    const a = show(full, { offer: "gitignore" });
    await tick(10);
    expect(a.lastFrame()).toContain("write a .gitignore");
    await type(a.stdin, "y");
    expect(a.onAction).toHaveBeenCalledWith({ kind: "gitignore" });
    const b = show(full, { offer: "gitignore" });
    await tick(10);
    await type(b.stdin, "n");
    expect(b.onClose).toHaveBeenCalled();
  });
});

describe("git actions", () => {
  it("psQuote doubles single quotes (O'Brien) and PowerShell's typographic quotes", () => {
    expect(psQuote("O'Brien")).toBe("'O''Brien'");
    expect(psQuote("a\u2019b")).toBe("'a\u2019\u2019b'");
    expect(psQuote("$env:X `whoami`")).toBe("'$env:X `whoami`'");
    expect(userCommands("O'Brien", "ob@example.com", false)).toEqual({ commands: ["git config user.name 'O''Brien'", "git config user.email 'ob@example.com'"] });
    expect(userCommands("Me", "me@x.io", true)).toEqual({ commands: ["git config --global user.name 'Me'", "git config --global user.email 'me@x.io'"] });
  });

  it("quotes for each shell family", () => {
    // PowerShell: single quotes, ' doubled.
    expect(shellQuote("powershell", "O'Brien")).toBe("'O''Brien'");
    // cmd.exe: double quotes; what cmd expands even inside them is refused.
    expect(shellQuote("cmd", "O'Brien")).toBe(`"O'Brien"`);
    for (const bad of ['a"b', "50%", "a&b", "a|b", "a^b", "a<b", "a>b", "hi!"]) expect(shellQuote("cmd", bad)).toBeUndefined();
    expect(userCommands("O'Brien", "ob@example.com", true, "cmd")).toEqual({ commands: [`git config --global user.name "O'Brien"`, `git config --global user.email "ob@example.com"`] });
    expect(userCommands("Tom & Jerry", "t@x.io", true, "cmd")).toMatchObject({ error: expect.stringContaining("cmd.exe") });
    expect(quoteProblem("cmd", "Tom & Jerry")).toContain("cmd.exe");
    expect(quoteProblem("powershell", "Tom & Jerry")).toBeUndefined();
    // POSIX shells: single quotes, ' closed, given in double quotes, reopened.
    expect(shellQuote("other", "O'Brien")).toBe(`'O'"'"'Brien'`);
    expect(shellQuote("other", "$HOME `x`")).toBe("'$HOME `x`'");
    expect(connectCommand({ ...full, remotes: [] } as GitPanelInfo, "https://github.com/a/b", "cmd")).toEqual({ command: `git remote add origin "https://github.com/a/b"`, replaces: false });
    expect(pushCommand({ ...full, upstream: undefined } as GitPanelInfo, "other")).toEqual({ command: "git push -u origin 'main'" });
  });

  it("the panel refuses a value cmd.exe can't take", async () => {
    const { stdin, onAction, lastFrame } = show({ ...full, user: { scope: "unset" } }, { shellFamily: "cmd" });
    await tick(10);
    await type(stdin, "u", "Tom & Jerry", "\r");
    expect(lastFrame()).toContain("cmd.exe");
    expect(onAction).not.toHaveBeenCalled();
  });

  it("push, pull and sign-in are hidden when the repository could make the shell's git run programs", async () => {
    const risky: GitPanelInfo = { ...full, shellRisk: "this repository has git hooks installed" } as GitPanelInfo;
    const { stdin, onAction, lastFrame } = show(risky);
    await tick(10);
    const f = lastFrame() ?? "";
    expect(f).not.toContain("p push");
    expect(f).not.toContain("l pull");
    expect(f).not.toContain("s sign in");
    expect(f).toContain("k check connection");
    expect(f).toContain("Push, pull and sign-in are off: this repository has git hooks installed.");
    await type(stdin, "p");
    await type(stdin, "s");
    expect(onAction).not.toHaveBeenCalled();
  });

  it("validates URLs", () => {
    for (const ok of ["https://github.com/o/r.git", "ssh://git@host:22/o/r", "git@github.com:o/r.git"]) expect(validateRemoteUrl(ok)).toBeUndefined();
    for (const bad of ["", "github.com/o/r", "https://github.com/o r", "https://x/'a'", "https://x/\x07", "file:///c/x", "--upload-pack=evil", "ext::sh -c x", "https://user:tok@github.com/o/r", "https://h/o&calc", "https://h/a|b", "https://h/%PATH%", "git@h:o/r^x", "https://h/<x>"]) {
      expect(validateRemoteUrl(bad)).toBeDefined();
    }
  });

  it("validates name and email", () => {
    expect(validateUserField("name", "O'Brien")).toBeUndefined();
    expect(validateUserField("name", "a\x1bb")).toBeDefined();
    expect(validateUserField("name", "Say \"hi\"")).toBeDefined();
    expect(validateUserField("email", "a\"b@c")).toBeDefined();
    expect(validateUserField("name", "")).toBeDefined();
    expect(validateUserField("email", "a@b.c")).toBeUndefined();
    expect(validateUserField("email", "a b@c")).toBeDefined();
    expect(validateUserField("email", "a\nb@c")).toBeDefined();
  });

  it("push without upstream uses origin and the branch; connect says add or set-url", () => {
    expect(pushCommand(full)).toEqual({ command: "git push" });
    const noUp: GitPanelInfo = { ...full, upstream: undefined } as GitPanelInfo;
    expect(pushCommand(noUp)).toEqual({ command: "git push -u origin 'main'" });
    expect("error" in pushCommand({ ...noUp, remotes: [] } as GitPanelInfo)).toBe(true);
    expect(connectCommand(full, "https://github.com/a/b")).toEqual({ command: "git remote set-url origin 'https://github.com/a/b'", replaces: true });
    expect(connectCommand({ ...full, remotes: [] } as GitPanelInfo, "https://github.com/a/b")).toMatchObject({ command: "git remote add origin 'https://github.com/a/b'" });
  });

  it("reconnect: GitHub login, a fetch for other https hosts, help for ssh, and no GCM", () => {
    expect(reconnectPlan({ name: "origin", url: "https://github.com/o/r" }, true)).toEqual({ kind: "command", command: "git credential-manager github login", via: "github" });
    expect(reconnectPlan({ name: "origin", url: "https://gitlab.example.com/o/r" }, true)).toEqual({
      kind: "command",
      command: "git -c credential.interactive=always fetch --dry-run origin",
      via: "fetch",
    });
    expect(reconnectPlan({ name: "origin", url: "git@github.com:o/r.git" }, true)).toEqual({ kind: "explain", text: SSH_SIGN_IN_TEXT });
    expect(reconnectPlan({ name: "origin", url: "https://github.com/o/r" }, false)).toEqual({ kind: "explain", text: NO_GCM_TEXT });
  });
});
