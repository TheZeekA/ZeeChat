import { describe, expect, it } from "vitest";
import { isReadOnlyCommand, PLAN_SHELL_REFUSAL } from "./readOnly";

describe("isReadOnlyCommand", () => {
  it("allows commands on the plan list, any case, with arguments", () => {
    for (const c of ["git diff -w", "Get-Content 'my file.txt' -Tail 5", "git status", "GIT Status -s", "git diff HEAD~1 -- src", "git log --oneline -5", "dir", "dir src", "Get-ChildItem -Recurse", "get-content README.md", "git status; git diff"]) {
      expect(isReadOnlyCommand(c), c).toBe(true);
    }
  });

  it("refuses anything else, a part that isn't on the list, look-alike names and unsplittable commands", () => {
    for (const c of [
      "npm test",
      "git push",
      "git statusx",
      "dirx",
      "Get-ContentX a",
      "git status; npm test",
      "Get-ChildItem | Remove-Item",
      "git status > out.txt",
      "Get-Content $(Remove-Item x)",
      "git diff --output=patch.txt",
      "git log --output patch.txt",
      'git diff "--output=src/main.ts"',
      "git log '--output=x' -1",
      'git log "--output"=x',
      "git diff --output x",
      "git diff --outp=x",
      'git log "-p"',
      "Get-Content a.log -Wait",
      'Get-Content a.log "-Wait"',
      "Get-Content a.log -wai",
      "git diff HEAD\u0085--output=x",
      "Get-Content a.log\u0085-Wait",
      "",
      "   ",
    ]) {
      expect(isReadOnlyCommand(c), c).toBe(false);
    }
  });

  it("the refusal text is the brief's", () => {
    expect(PLAN_SHELL_REFUSAL).toBe(
      "Error: plan mode can only run read-only commands that an allow rule permits (git status, git diff, git log, dir, Get-ChildItem, Get-Content). Ask the user to switch to build (Shift+Tab).",
    );
  });
});
