import { describe, expect, it } from "vitest";
import { evaluate, validateRules, type RuleLayer } from "./rules";

const layer = (rules: RuleLayer["rules"], source = "C:/u/global.json", trusted = true): RuleLayer => ({ source, trusted, rules });

describe("evaluate", () => {
  it("deny anywhere wins over allow elsewhere", () => {
    const layers = [
      layer({ shell: { "Remove-Item*": "deny" } }, "global.json"),
      layer({ shell: { "Remove-Item*": "allow", "npm test*": "allow" } }, "project.json"),
    ];
    expect(evaluate("shell", "Remove-Item -Recurse x", layers, true)).toEqual({ effect: "deny", rule: "Remove-Item*", source: "global.json" });
    // A deny on one part of a compound command denies the whole command.
    expect(evaluate("shell", "npm test; Remove-Item x", layers, true)).toMatchObject({ effect: "deny", rule: "Remove-Item*" });
    // Also when the command can't be split.
    expect(evaluate("shell", "npm test > out.txt; Remove-Item x", layers, true)).toMatchObject({ effect: "deny" });
    // Paths: deny beats the more specific allow.
    const files = [layer({ edit: { "src/**": "allow" } }), layer({ edit: { "**/*.lock": "deny" } }, "p.json")];
    expect(evaluate("edit", "src/yarn.lock", files, true)).toMatchObject({ effect: "deny", rule: "**/*.lock", source: "p.json" });
  });

  it("ask beats allow", () => {
    const layers = [layer({ shell: { "git *": "ask", "git status*": "allow" } })];
    expect(evaluate("shell", "git status", layers, true)).toMatchObject({ effect: "ask", rule: "git *" });
  });

  it("project allow ignored when untrusted", () => {
    const project = layer({ shell: { "npm test*": "allow" }, edit: { "src/**": "allow", "*.md": "ask" }, mcp: "allow" }, "proj.json", false);
    expect(evaluate("shell", "npm test", [project], true)).toEqual({});
    expect(evaluate("edit", "src/a.ts", [project], true)).toEqual({});
    expect(evaluate("mcp", "mcp__x__y", [project], true)).toEqual({});
    // Its ask and deny rules still apply.
    expect(evaluate("edit", "README.md", [project], true)).toMatchObject({ effect: "ask", source: "proj.json" });
  });

  it("shell allow needs every part", () => {
    const layers = [layer({ shell: { "npm test*": "allow", "git status": "allow" } })];
    expect(evaluate("shell", "npm test -- --watch=false", layers, true)).toMatchObject({ effect: "allow", rule: "npm test*" });
    expect(evaluate("shell", "git status && npm test", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("shell", "git status && git push", layers, true)).toEqual({});
    expect(evaluate("shell", "NPM TEST", layers, true)).toMatchObject({ effect: "allow" });
    // npm runner options still force a prompt.
    expect(evaluate("shell", "npm test --script-shell=calc.exe", layers, true)).toEqual({});
  });

  it("shell allow refused for non-PowerShell", () => {
    const layers = [layer({ shell: { "npm test*": "allow", "del *": "deny" } })];
    expect(evaluate("shell", "npm test", layers, false)).toEqual({});
    expect(evaluate("shell", "del x", layers, false)).toMatchObject({ effect: "deny" });
  });

  it("round-1 compound/disguised commands are never allowed by \"npm test*\"", () => {
    const layers = [layer({ shell: { "npm test*": "allow", "git status*": "allow" } })];
    for (const cmd of ["npm test; Remove-Item -Recurse x", "git status | Out-File a.txt", "npm test $(rm x)", "npm test `rm x`", "npm test > out.txt"]) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
  });

  it("refused one-word runtime allow patterns are never honoured", () => {
    const layers = [layer({ shell: { "node*": "allow", "git *": "allow", "*": "allow" } })];
    expect(evaluate("shell", "node -e x", layers, true)).toEqual({});
    expect(evaluate("shell", "git -c alias.x=!calc x", layers, true)).toEqual({});
  });

  it("wildcards before the fixed text never allow a runtime: node *.js, python *test.py, * --version", () => {
    const layers = [layer({ shell: { "node *.js": "allow", "python *test.py": "allow", "* --version": "allow", "node*": "allow" } })];
    for (const cmd of [
      `node -e "require('child_process').exec('calc')" a.js`,
      'python -c "import os" test.py',
      'node -e "x" --version',
      "node a.js",
      "python mytest.py",
    ]) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
    expect(validateRules(layers[0])).toEqual([
      'C:/u/global.json: "node *.js" would allow any node command; name the full command instead.',
      'C:/u/global.json: "python *test.py" would allow any python command; name the full command instead.',
      'C:/u/global.json: "* --version" would allow any command; name the full command instead.',
      'C:/u/global.json: "node*" would allow any node command; name the full command instead.',
    ]);
    // Path and extension don't hide the runtime.
    expect(validateRules(layer({ shell: { "C:\\tools\\Node.EXE *": "allow", "npx.cmd *": "allow" } }))).toHaveLength(2);
  });

  it("interpreter code options always ask, even under a two-word allow", () => {
    const layers = [layer({ shell: { "node scripts/build.js*": "allow", "python tools/gen.py*": "allow", "git status*": "allow" } })];
    expect(evaluate("shell", "node scripts/build.js --prod", layers, true)).toMatchObject({ effect: "allow" });
    for (const cmd of [
      "node scripts/build.js -e x",
      "node scripts/build.js --eval=x",
      "node scripts/build.js --require ./evil",
      "node scripts/build.js -pe x",
      "python tools/gen.py -c x",
      "python tools/gen.py -m http.server",
      "node scripts/build.js --import ./x.mjs",
    ]) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
    // git's options are fixed by the two literal words; -c after the subcommand isn't special.
    expect(evaluate("shell", "git status -s", layers, true)).toMatchObject({ effect: "allow" });
  });

  it('"git status*" does not allow git statusfoo; deny keeps the broad wildcard', () => {
    const layers = [layer({ shell: { "git status*": "allow" } })];
    expect(evaluate("shell", "git status", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("shell", "git status --short", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("shell", "git statusfoo", layers, true)).toEqual({});
    expect(evaluate("shell", "rmdir x", [layer({ shell: { "rm*": "deny" } })], true)).toMatchObject({ effect: "deny" });
  });

  it('a one-word "Get-Content*" names one program: allowed, not refused as any command', () => {
    const layers = [layer({ shell: { "Get-Content*": "allow" } })];
    expect(validateRules(layers[0])).toEqual([]);
    expect(evaluate("shell", "Get-Content hello.txt", layers, true)).toMatchObject({ effect: "allow", rule: "Get-Content*" });
    expect(evaluate("shell", "Get-Content", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("shell", "Get-ContentX hello.txt", layers, true)).toEqual({});
    // A wildcard inside the first word still hands over many programs.
    expect(validateRules(layer({ shell: { "Get-*": "allow", "Get-Content* x": "allow", "Get*Content": "allow" } }))).toHaveLength(3);
  });

  it("path patterns without a slash match the file name at any depth", () => {
    const layers = [layer({ edit: { "*.lock": "deny", ".env": "ask", "src/*.ts": "allow" } })];
    expect(evaluate("edit", "yarn.lock", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("edit", "packages/a/yarn.lock", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("edit", "config/.env", layers, true)).toMatchObject({ effect: "ask" });
    // With a slash the pattern is anchored at the folder.
    expect(evaluate("edit", "src/a.ts", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("edit", "lib/src/a.ts", layers, true)).toEqual({});
    expect(evaluate("read", "a/b/secret.key", [layer({ read: { "*.key": "allow" } })], true)).toMatchObject({ effect: "allow" });
  });

  it("edit deny and ask rules always apply to write, even with write rules", () => {
    const layers = [layer({ edit: { "*.lock": "deny", "docs/**": "ask", "src/**": "allow" }, write: { "**": "allow" } })];
    expect(evaluate("write", "yarn.lock", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("write", "docs/a.md", layers, true)).toMatchObject({ effect: "ask" });
    expect(evaluate("write", "lib/x.ts", layers, true)).toMatchObject({ effect: "allow", rule: "**" });
  });

  it("fetch_url rules match the normalised URL", () => {
    const layers = [layer({ fetch_url: { "https://evil.example/*": "deny", "https://docs.example/*": "allow" } })];
    expect(evaluate("fetch_url", "https://EVIL.example:443/x", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("fetch_url", "https://user:pw@evil.example/x", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("fetch_url", "https://Docs.Example/a/b", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("fetch_url", "https://evil.example.com/x", layers, true)).toEqual({});
  });

  it("code options with attached values always ask", () => {
    const layers = [layer({ shell: { "python tools/gen.py*": "allow", "node scripts/b.js*": "allow" } })];
    for (const cmd of [
      "python tools/gen.py -u -c'print(1)'",
      'python tools/gen.py -u -c"print(1)"',
      "node scripts/b.js --no-warnings -r./x.js",
      "node scripts/b.js --require=./x.js",
      "node scripts/b.js --import=./x.mjs",
      "node scripts/b.js -Ic",
    ]) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
  });

  it("quoted program paths and an option as second word are refused for runtimes", () => {
    const w = validateRules(
      layer({ shell: { '"C:\\Program Files\\nodejs\\node.exe" *.js': "allow", "py -3 *": "allow", "python -u *": "allow", "npm test*": "allow", '"C:\\x y\\tool.exe" run*': "allow" } }, "s.json"),
    );
    expect(w).toEqual([
      's.json: ""C:\\Program Files\\nodejs\\node.exe" *.js" would allow any node command; name the full command instead.',
      's.json: "py -3 *" would allow any py command; name the full command instead.',
      's.json: "python -u *" would allow any python command; name the full command instead.',
    ]);
    const layers = [layer({ shell: { "python -u *": "allow" } })];
    expect(evaluate("shell", "python -u -c'print(1)'", layers, true)).toEqual({});
  });

  it("fetch_url patterns are normalised like the URL", () => {
    const exact = [layer({ fetch_url: { "https://evil.com": "deny" } })];
    expect(evaluate("fetch_url", "https://evil.com", exact, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("fetch_url", "https://EVIL.com:443/", exact, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("fetch_url", "https://u:p@evil.com/x", exact, true)).toEqual({});
    const star = [layer({ fetch_url: { "HTTPS://Evil.COM:443*": "deny" } })];
    expect(evaluate("fetch_url", "https://u:p@evil.com/x", star, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("fetch_url", "https://evil.com", star, true)).toMatchObject({ effect: "deny" });
    // No path in the pattern's prefix: it still matches longer host names, never less.
    expect(evaluate("fetch_url", "https://evil.com.example.io/", star, true)).toMatchObject({ effect: "deny" });
    // Allow URL patterns keep `*` as any characters.
    expect(evaluate("fetch_url", "https://docs.example/abc", [layer({ fetch_url: { "https://docs.example/a*": "allow" } })], true)).toMatchObject({ effect: "allow" });
  });

  it("a literal path naming a folder covers everything in it", () => {
    const layers = [layer({ read: { secrets: "deny", "src/gen": "ask", "C:/data/private": "deny" } })];
    expect(evaluate("read", "secrets", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("read", "secrets/x", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("read", "a/secrets/x", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("read", "a/secretsx/y", layers, true)).toEqual({});
    expect(evaluate("read", "src/gen/x.ts", layers, true)).toMatchObject({ effect: "ask" });
    expect(evaluate("read", "lib/src/gen/x.ts", layers, true)).toEqual({});
    expect(evaluate("read", "C:/Data/Private/a.txt", layers, true)).toMatchObject({ effect: "deny" });
  });

  it("a pattern starting with ./ (or .\\) is from the project folder: literal and glob", () => {
    const layers = [layer({ read: { "./secrets": "deny", "./.env": "deny", ".\\keys\\": "deny", "./*.pem": "deny", "./conf/**": "ask" } })];
    expect(evaluate("read", "secrets", layers, true)).toMatchObject({ effect: "deny", rule: "./secrets" });
    expect(evaluate("read", "secrets/x", layers, true)).toMatchObject({ effect: "deny", rule: "./secrets" });
    expect(evaluate("read", "Secrets/deep/x.txt", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("read", ".env", layers, true)).toMatchObject({ effect: "deny", rule: "./.env" });
    expect(evaluate("read", "keys/id_rsa", layers, true)).toMatchObject({ effect: "deny", rule: ".\\keys\\" });
    expect(evaluate("read", "server.pem", layers, true)).toMatchObject({ effect: "deny", rule: "./*.pem" });
    expect(evaluate("read", "conf/a/b.json", layers, true)).toMatchObject({ effect: "ask", rule: "./conf/**" });
    // Anchored at the project folder: the same names deeper down are not these rules.
    expect(evaluate("read", "a/secrets/x", layers, true)).toEqual({});
    expect(evaluate("read", "pkg/.env", layers, true)).toEqual({});
    expect(evaluate("read", "certs/server.pem", layers, true)).toEqual({});
    expect(evaluate("read", "secretsx/y", layers, true)).toEqual({});
    // Allow rules read ./ the same way.
    const allow = [layer({ edit: { "./src/**": "allow", "./README.md": "allow" } })];
    expect(evaluate("edit", "src/a.ts", allow, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("edit", "README.md", allow, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("edit", "lib/src/a.ts", allow, true)).toEqual({});
  });

  it("edit glob src/** allows src/a/b.ts not lib/x.ts", () => {
    const layers = [layer({ edit: { "src/**": "allow" } })];
    expect(evaluate("edit", "src/a/b.ts", layers, true)).toMatchObject({ effect: "allow", rule: "src/**" });
    expect(evaluate("edit", "SRC/.hidden/b.ts", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("edit", "lib/x.ts", layers, true)).toEqual({});
  });

  it("outside paths need an absolute pattern that names them", () => {
    const layers = [layer({ read: { "C:/Users/me/notes/**": "allow", "**": "allow" }, edit: "allow" })];
    expect(evaluate("read", "C:/Users/me/notes/a.md", layers, true)).toMatchObject({ effect: "allow", rule: "C:/Users/me/notes/**" });
    expect(evaluate("read", "c:/users/me/notes/a.md", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("read", "C:/Windows/win.ini", layers, true)).toEqual({});
    // A bare allow does not reach outside the folder...
    expect(evaluate("edit", "D:/x.txt", layers, true)).toEqual({});
    // ...but a bare deny does.
    expect(evaluate("edit", "D:/x.txt", [layer({ edit: "deny" })], true)).toMatchObject({ effect: "deny" });
    // Backslashes in patterns are read as separators.
    expect(evaluate("read", "C:/data/a.txt", [layer({ read: { "C:\\data\\**": "allow" } })], true)).toMatchObject({ effect: "allow" });
  });

  it("write falls back to edit rules", () => {
    const editOnly = [layer({ edit: { "src/**": "allow", "*.lock": "deny" } })];
    expect(evaluate("write", "src/new.ts", editOnly, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("write", "yarn.lock", editOnly, true)).toMatchObject({ effect: "deny" });
    const both = [layer({ edit: { "src/**": "allow" }, write: { "docs/**": "allow" } })];
    expect(evaluate("write", "src/new.ts", both, true)).toEqual({});
    expect(evaluate("write", "docs/a.md", both, true)).toMatchObject({ effect: "allow" });
  });

  it("bare values apply to every use; mcp patterns match tool names", () => {
    const layers = [layer({ fetch_url: "ask", web_search: "allow", mcp: { "mcp__github__*": "allow", "mcp__github__delete*": "deny" } })];
    expect(evaluate("fetch_url", "https://example.com/a", layers, true)).toEqual({ effect: "ask", rule: "fetch_url", source: "C:/u/global.json" });
    expect(evaluate("web_search", "anything", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("mcp", "mcp__github__search", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("mcp", "mcp__github__delete_repo", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("mcp", "mcp__other__x", layers, true)).toEqual({});
    // A settings-file server's tools match by the server's short name too.
    expect(evaluate("mcp", "mcp__settings_github__search", layers, true)).toMatchObject({ effect: "allow" });
    expect(evaluate("mcp", "mcp__settings_github__delete_repo", layers, true)).toMatchObject({ effect: "deny" });
    expect(evaluate("mcp", "mcp__settings_other__x", layers, true)).toEqual({});
    expect(evaluate("fetch_url", "https://evil.example/x", [layer({ fetch_url: { "https://evil.example/*": "deny" } })], true)).toMatchObject({ effect: "deny" });
  });

  it("layers without permissions are fine", () => {
    expect(evaluate("shell", "npm test", [layer(undefined)], true)).toEqual({});
  });
});

describe("validateRules", () => {
  it('"node*" allow refused with warning', () => {
    const w = validateRules(layer({ shell: { "node*": "allow", "git *": "allow", "npm test*": "allow", "node*.js": "deny" } }, "C:/p/s.json"));
    expect(w).toContain('C:/p/s.json: "node*" would allow any node command; name the full command instead.');
    expect(w).toContain('C:/p/s.json: "git *" would allow any git command; name the full command instead.');
    expect(w).toHaveLength(2);
  });

  it("no warnings for a clean layer", () => {
    expect(validateRules(layer({ shell: { "npm test*": "allow" }, edit: { "src/**": "allow" } }))).toEqual([]);
    expect(validateRules(layer(undefined))).toEqual([]);
  });
});

describe("quoted code options under accepted allow rules", () => {
  it("still ask", () => {
    const layers = [layer({ shell: { "npx tsx *": "allow", "bun run *": "allow", "deno eval *": "allow" } })];
    expect(evaluate("shell", "npx tsx a.ts", layers, true)).toMatchObject({ effect: "allow" });
    for (const cmd of [`npx tsx -"e" x`, `npx tsx -'e' x`, `npx tsx --"eval"=x`, `bun run -"e" x`, `bun run --"eval"=x`, "deno eval x"]) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
  });
});

describe("git output options", () => {
  it("a git part writing a file is never allowed by an allow rule", () => {
    const layers = [layer({ shell: { "git diff*": "allow", "git log*": "allow" } })];
    for (const cmd of ['git diff "--output=src/main.ts"', "git log '--output=x' -1", "git diff --output x", 'git log "--output"=x']) {
      expect(evaluate("shell", cmd, layers, true), cmd).toEqual({});
    }
    expect(evaluate("shell", "git diff HEAD", layers, true).effect).toBe("allow");
  });
});

describe("U+0085 (NEL)", () => {
  it("a command containing it is never allowed by an allow rule", () => {
    const layers = [layer({ shell: { "git diff*": "allow" } })];
    expect(evaluate("shell", "git diff HEAD\u0085--output=x", layers, true)).toEqual({});
  });
});
