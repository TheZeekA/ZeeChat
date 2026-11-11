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
