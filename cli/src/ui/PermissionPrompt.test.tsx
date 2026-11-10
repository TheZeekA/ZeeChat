import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { PromptRequest } from "../permissions/types";
import { PermissionPrompt } from "./PermissionPrompt";
import { tick } from "./testkit";

const shell = (always: boolean): PromptRequest => ({
  kind: "shell",
  title: "Run a shell command",
  detail: "npm test",
  options: [
    { value: "once", label: "Allow once" },
    ...(always ? [{ value: "always" as const, label: "Always allow `npm test` in this folder" }] : []),
    { value: "deny", label: "Deny" },
  ],
});

describe("PermissionPrompt", () => {
  it("lists once, always and deny for a shell command with a rule", () => {
    const frame = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("Run a shell command");
    expect(frame).toContain("npm test");
    expect(frame).toContain("1. Allow once");
    expect(frame).toContain("2. Always allow `npm test` in this folder");
    expect(frame).toContain("3. Deny");
    expect(frame).toContain("4. Deny and tell it why");
  });

  it("has no always option when the gate offers none", () => {
    const frame = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={() => {}} />).lastFrame() ?? "";
    expect(frame).not.toContain("Always allow");
    expect(frame).toContain("1. Allow once");
    expect(frame).toContain("2. Deny");
  });

  it("answers with the chosen option", async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} />);
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
  });

  it("answers by number", async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} />);
    await tick(10);
    stdin.write("2");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
  });

  it("denies with a reason", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} />);
    await tick(10);
    stdin.write("3");
    await tick(30);
    expect(lastFrame()).toContain("Tell it why");
    stdin.write("use pnpm");
    await tick(40);
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny", reason: "use pnpm" });
  });

  it("shows an edit's diff", () => {
    const req: PromptRequest = {
      kind: "edit",
      title: "Edit src/a.ts",
      detail: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      options: [
        { value: "once", label: "Allow once" },
        { value: "session", label: "Allow all edits this session" },
        { value: "deny", label: "Deny" },
      ],
    };
    const frame = render(<PermissionPrompt request={req} width={80} onAnswer={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("-old");
    expect(frame).toContain("+new");
    expect(frame).toContain("Allow all edits this session");
  });
});
