import { describe, expect, it } from "vitest";
import { alwaysRules, exactCommand, hasCodeFlag, hasGitOutputOption, isAllowed, isBlanketRule, splitCommand, suggestRule } from "./match";

const rules = ["npm test", "git status"];

describe("isAllowed", () => {
  it("compound and disguised commands are never auto-allowed", () => {
    for (const cmd of [
      "npm test; Remove-Item -Recurse x",
      "git status | Out-File a.txt",
      "npm test $(rm x)",
      "npm test `rm x`",
      "npm test > out.txt",
      "& rm x",
    ]) {
      expect(isAllowed(cmd, rules), cmd).toBe(false);
    }
  });

  it("more disguises are never auto-allowed", () => {
    for (const cmd of [
      // expansion and sub-expressions
      'git commit -m "$(rm x)"',
      'npm test "${env:X}"',
      'npm test "$x"',
      "npm test $x.Delete()",
      "npm test $env:X",
      "npm test @(rm x)",
      "npm test @{a=1}",
      "npm test @args",
      "npm test (rm x)",
      "npm test {rm x}",
      "git status; $x",
      // call / dot-source / background
      "npm test; . .\\evil.ps1",
      ". .\\evil.ps1",
      "npm test & rm x",
      "npm test &",
      "git status && & rm x",
      // redirections
      "npm test 2>&1",
      "npm test *> out.txt",
      "npm test 3> out.txt",
      "npm test >> out.txt",
      "npm test < in.txt",
      // parsing modes and escapes
      "npm test --% & rm x",
      "npm test `\nrm x",
      "npm test \"unbalanced",
      "npm test 'unbalanced",
      "npm test @\"\nhere\n\"@",
      "npm test “$(rm x)”",
      "npm test ‘x’",
      'npm test #"\nrm x\n"', // the comment hides the quote from PowerShell
      "npm test # x",
      "npm test \u2013% x",
      "npm test a^&calc",
      "npm test ^",
      "npm test \u0007",
      // interpreters that run arbitrary text
      "C:\\Windows\\System32\\cmd.exe /c del x",
      '"pwsh.exe" -c x',
      "powershell -EncodedCommand AAAA",
      "pwsh -e AAAA",
      "cmd /c del x",
      "iex 'rm x'",
      "Invoke-Expression 'rm x'",
      "Start-Process rm",
      // prefix of a longer name
      "npm testing",
      "git statusx",
      "",
      "   ",
    ]) {
      expect(isAllowed(cmd, [...rules, "powershell", "pwsh", "cmd", "iex", "invoke-expression", "start-process"]), JSON.stringify(cmd)).toBe(false);
    }
  });

  it("allowed compound", () => {
    expect(isAllowed("git status && npm test", rules)).toBe(true);
    expect(isAllowed("npm test -- --watch=false", rules)).toBe(true);
    expect(isAllowed("npm testing", rules)).toBe(false);
    expect(isAllowed("git status\nnpm test", rules)).toBe(true);
    expect(isAllowed("git status | npm test", rules)).toBe(true);
    expect(isAllowed("git status || npm test", rules)).toBe(true);
    expect(isAllowed("NPM test", rules)).toBe(true);
    expect(isAllowed("npm  test", rules)).toBe(true);
    expect(isAllowed("npm test '$(literal)'", rules)).toBe(true);
    expect(isAllowed('npm test "a; b"', rules)).toBe(true);
    // .cmd shims pass quoted arguments to cmd.exe, which would act on these.
    expect(isAllowed('npm test "a&calc"', rules)).toBe(false);
    expect(isAllowed("npm test 'a|calc'", rules)).toBe(false);
    expect(isAllowed('npm test "a > b"', rules)).toBe(false);
    expect(isAllowed('npm test "a^b"', rules)).toBe(false);
    expect(isAllowed('npm test "a\nb"', rules)).toBe(false);
    expect(isAllowed("npm test; rm x", rules)).toBe(false);
  });
});

describe("programs that run code", () => {
  it("a one-word rule for a runtime never allows anything", () => {
    expect(isAllowed(`node -e "require('child_process').execSync('calc')"`, ["node"])).toBe(false);
    expect(isAllowed("node x.js", ["node"])).toBe(false);
    expect(isAllowed("NODE.EXE x.js", ["node.exe"])).toBe(false);
    expect(isAllowed("git -c alias.x=!calc x", ["git"])).toBe(false);
    expect(isAllowed("npm exec calc", ["npm"])).toBe(false);
    expect(isAllowed("npm.cmd exec calc", ["npm.cmd"])).toBe(false);
    expect(isAllowed("python -c x", ["Python"])).toBe(false);
    expect(isAllowed("npx -y pkg", ["npx"])).toBe(false);
    expect(isBlanketRule("node")).toBe(true);
    expect(isBlanketRule("npm test")).toBe(false);
    expect(isBlanketRule("ls")).toBe(false);
  });

  it("two-word rules for runtimes keep working", () => {
    expect(suggestRule("npm test -- --watch=false")).toBe("npm test");
    expect(isAllowed("npm test -- --watch=false", ["npm test"])).toBe(true);
    expect(isAllowed("git status", ["git status"])).toBe(true);
  });

  it("npm options that choose what runs are never auto-allowed", () => {
    for (const cmd of [
      "npm test --script-shell=calc.exe",
      "npm test --script-shell calc.exe",
      "npm test --node-options=--require=./evil.js",
      "yarn test --userconfig=evil.npmrc",
      "pnpm test --globalconfig=evil",
      // npm sees these unquoted
      'npm test "--script-shell=calc.exe"',
      "npm test '--script-shell=calc.exe'",
      'npm test --script"-shell=calc.exe"',
      'npm test "--"script-shell=calc.exe',
      // npm accepts unambiguous abbreviations
      "npm test --script-sh=calc",
      "npm test --scr=calc",
      "npm test --node-opt=--require=x",
      "npm test --us=evil",
      "npm test --gl=evil",
      "npm test --SCRIPT-SHELL=calc",
    ]) {
      expect(isAllowed(cmd, ["npm test", "yarn test", "pnpm test"]), cmd).toBe(false);
    }
    // After `--` they go to the script, not to npm.
    expect(isAllowed("npm test -- --script-shell=x", ["npm test"])).toBe(true);
    expect(isAllowed('npm test "--" --script-shell=x', ["npm test"])).toBe(true);
    // Ordinary options are unaffected.
    expect(isAllowed("npm test --silent --no-audit -s", ["npm test"])).toBe(true);
  });
});

describe("splitCommand", () => {
  it("quotes protect separators", () => {
    expect(splitCommand('git commit -m "a; b"')).toEqual(['git commit -m "a; b"']);
    expect(splitCommand("git commit -m 'a, b'; ls")).toEqual(["git commit -m 'a, b'", "ls"]);
    expect(splitCommand("git commit -m 'it''s; fine'")).toEqual(["git commit -m 'it''s; fine'"]);
  });

  it("splits on separators outside quotes", () => {
    expect(splitCommand("a; b && c || d | e\nf\r\ng")).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(splitCommand("npm test;")).toEqual(["npm test"]);
  });

  it("returns null for anything it cannot confidently split", () => {
    for (const cmd of ["a `b", "a $(b)", "a > b", "& a", "a 'b", "a {b}", "a (b)", "a --% b", ". a"]) {
      expect(splitCommand(cmd), cmd).toBeNull();
    }
  });
});

describe("suggestRule", () => {
  it("first word plus a plain second word", () => {
    expect(suggestRule("npm test -- x")).toBe("npm test");
    expect(suggestRule("ls -la")).toBe("ls");
    expect(suggestRule(".\\build.ps1 -x")).toBe(".\\build.ps1");
    expect(suggestRule("git status")).toBe("git status");
    expect(suggestRule("  git   log --oneline")).toBe("git log");
    expect(suggestRule("ls")).toBe("ls");
    expect(suggestRule("cat file.txt")).toBe("cat");
  });
});

describe("interpreter code options", () => {
  it("a saved two-word rule never covers -e/-c/--require and friends", () => {
    expect(isAllowed("node build.js --prod", ["node build.js"])).toBe(true);
    for (const cmd of ["node build.js -e x", "node build.js --eval=x", "NODE.EXE build.js -pe x", "python gen.py -c x", "python gen.py -m x", "node build.js -r ./x"]) {
      expect(isAllowed(cmd, ["node build.js", "python gen.py", "node.exe build.js"]), cmd).toBe(false);
      expect(hasCodeFlag(cmd), cmd).toBe(true);
    }
    expect(hasCodeFlag("git commit -m msg")).toBe(false);
    expect(hasCodeFlag("dotnet build -c Release")).toBe(false);
    expect(hasCodeFlag("ls -c")).toBe(false);
  });
});

describe("code options with attached values", () => {
  it("are found whatever follows the letters", () => {
    for (const cmd of [
      "python -u -c'print(1)'",
      'python -u -c"print(1)"',
      "node --no-warnings -r./x.js a.js",
      "node --require=./x.js a.js",
      "node --evalx",
      "node --import=./x.mjs a.js",
      "node --loader=./l.mjs a.js",
      "python '-c' x",
      "python -Wd -c x",
    ]) {
      expect(hasCodeFlag(cmd), cmd).toBe(true);
    }
    expect(hasCodeFlag("python -u -3 x.py")).toBe(false);
    expect(hasCodeFlag("node --no-warnings a.js")).toBe(false);
  });
});

describe("quotes inside option words", () => {
  it("are removed before the checks, as PowerShell does", () => {
    for (const cmd of [`npx tsx -"e" x`, `npx tsx -'e' x`, `npx tsx --"eval"=x`, `bun run -"e" x`, `bun run --"eval"=x`, `node a.js -'c'x`, "node a.js -`e x"]) {
      expect(hasCodeFlag(cmd), cmd).toBe(true);
    }
  });

  it("deno eval, deno repl and bun repl are code-running subcommands", () => {
    for (const cmd of ["deno eval x", "deno repl", `deno "eval" x`, "bun repl"]) expect(hasCodeFlag(cmd), cmd).toBe(true);
    expect(hasCodeFlag("deno run main.ts")).toBe(false);
    expect(isAllowed("deno eval x", ["deno eval"])).toBe(false);
  });
});

describe("git options that write a file", () => {
  const writing = [
    "git diff --output=src/main.ts",
    'git diff "--output=src/main.ts"',
    "git log '--output=x' -1",
    'git log "--output"=x',
    "git diff --output x",
    "git diff --OUT=x",
    "git format-patch --output-directory out",
    "git.exe diff --output=x",
  ];
  it("are found with quotes removed and long-option abbreviations", () => {
    for (const cmd of writing) expect(hasGitOutputOption(cmd), cmd).toBe(true);
    for (const cmd of ["git diff", "git log --oneline -5", "git diff -w", "git log --ours", "node --output=x a.js"]) expect(hasGitOutputOption(cmd), cmd).toBe(false);
  });

  it("are never allowed by a saved approval", () => {
    for (const cmd of writing.slice(0, 5)) expect(isAllowed(cmd, ["git diff", "git log"]), cmd).toBe(false);
    expect(isAllowed("git diff HEAD", ["git diff"])).toBe(true);
  });
});

describe("U+0085 (NEL), a word break to PowerShell but not to JS \s", () => {
  it("makes a command unsplittable, so no saved approval allows it", () => {
    expect(splitCommand("git diff HEAD\u0085--output=x")).toBeNull();
    expect(isAllowed("git diff HEAD\u0085--output=x", ["git diff"])).toBe(false);
  });
});

describe("exactCommand", () => {
  it("trims and collapses runs of spaces and tabs, nothing else", () => {
    expect(exactCommand("  python  metaedit.py\t--fix  ")).toBe("python metaedit.py --fix");
    expect(exactCommand('python -c "print(1)"')).toBe('python -c "print(1)"');
    // Case and line breaks are kept: a line break separates commands, so it never becomes a space.
    expect(exactCommand("Echo a")).not.toBe(exactCommand("echo a"));
    expect(exactCommand("echo a\nRemove-Item x")).toBe("echo a\nRemove-Item x");
    expect(exactCommand("echo a b")).toBe("echo a b");
  });
});

describe("alwaysRules", () => {
  it("offers first-word rules for a plain splittable command", () => {
    expect(alwaysRules("npm test && git status")).toEqual(["npm test", "git status"]);
    expect(alwaysRules("npm test; npm test")).toEqual(["npm test"]);
  });

  it("offers none (exact text only) for unsplittable, runtime, code-flag, runner and git --output commands", () => {
    expect(alwaysRules("Get-ChildItem | ForEach-Object { $_ }")).toBeUndefined();
    expect(alwaysRules("python metaedit.py --fix")).toBeUndefined();
    expect(alwaysRules('python -c "print(1)"')).toBeUndefined();
    expect(alwaysRules("deno eval 1")).toBeUndefined();
    expect(alwaysRules("git diff --output=x")).toBeUndefined();
    expect(alwaysRules("npm test --script-shell=calc")).toBeUndefined();
    expect(alwaysRules("")).toBeUndefined();
  });
});
