import { render } from "ink-testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptRequest } from "../permissions/types";
import { forgetEnters, useKeys } from "./keys";
import { PermissionPrompt } from "./PermissionPrompt";
import { tick } from "./testkit";

/** Stands in for the app's own key listener, which sees keys before a prompt appears. */
function Listener() {
  useKeys(() => {});
  return null;
}

const shell = (always: boolean): PromptRequest => ({
  kind: "shell",
  title: "Run a shell command",
  detail: "npm test",
  options: [
    { value: "once", label: "Allow once" },
    ...(always ? [{ value: "always" as const, label: "Always allow `npm test` in this project" }] : []),
    { value: "deny", label: "Deny" },
  ],
});

describe("PermissionPrompt", () => {
  beforeEach(() => forgetEnters());

  it("lists once, always and deny for a shell command with a rule", () => {
    const frame = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("Run a shell command");
    expect(frame).toContain("npm test");
    expect(frame).toContain("1. Allow once");
    expect(frame).toContain("2. Always allow `npm test` in this project");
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
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
  });

  it("a digit only moves the selection; a lone Enter answers", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    for (const [d, label] of [["2", "2. Deny"], ["3", "3. Deny and tell it why"], ["1", "1. Allow once"], ["2", "2. Deny"]]) {
      stdin.write(d);
      await tick();
      expect(lastFrame()).toContain(`> ${label}`);
    }
    expect(onAnswer).not.toHaveBeenCalled();
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
  });

  it('"1\r" in one chunk answers nothing', async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("1\r");
    await tick();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("after typing ahead, Enter answers nothing (with a hint) until the selection moves", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    // "2" picks Always allow; the rest of "2. fix the build" puts it back on the default.
    for (const ch of "2. fix the build") {
      stdin.write(ch);
      await tick(15);
    }
    expect(lastFrame()).toContain("> 1. Allow once");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt.");
    stdin.write("\x1b[B");
    await tick();
    stdin.write("\x1b[A");
    await tick(150);
    expect(lastFrame()).not.toContain("Your typing went to this prompt.");
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
  });

  it('slow type-ahead ending in a digit ("step 2") then Enter answers nothing; an arrow then Enter answers', async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    for (const ch of "step 2") {
      stdin.write(ch);
      await tick(150);
    }
    expect(lastFrame()).toContain("> 1. Allow once");
    stdin.write("\r");
    await tick();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt.");
    stdin.write("\x1b[B");
    await tick(150);
    expect(lastFrame()).not.toContain("Your typing went to this prompt.");
    expect(lastFrame()).toContain("> 2. Always allow");
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
  });

  it("Tab after typing is more typing: Enter still answers nothing", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("x");
    await tick(150);
    stdin.write("\t");
    await tick(150);
    expect(lastFrame()).toContain("> 1. Allow once");
    stdin.write("\r");
    await tick();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt.");
  });

  it("typing in the reason box shows no hint and Enter there still denies", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("3");
    await tick(30);
    stdin.write("\r");
    await tick(30);
    for (const ch of "no 1") {
      stdin.write(ch);
      await tick(30);
    }
    expect(lastFrame()).not.toContain("Your typing went to this prompt.");
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny", reason: "no 1" });
  });

  it("Enter without typing first still answers the opening default", async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
  });

  it("denies with a reason", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("3");
    await tick(30);
    stdin.write("\r");
    await tick(30);
    expect(lastFrame()).toContain("Tell it why");
    stdin.write("use pnpm");
    await tick(40);
    stdin.write("\r");
    await tick();
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny", reason: "use pnpm" });
  });

  it("ignores Enter within the guard time after it appears", async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} />);
    await tick(10);
    stdin.write("\r");
    await tick(100);
    expect(onAnswer).not.toHaveBeenCalled();
    await tick(400);
    stdin.write("\r");
    await tick(20);
    expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
  });

  describe("an Enter held since before it appeared", () => {
    it("held Enter from before the prompt is ignored", async () => {
      const onAnswer = vi.fn();
      const app = render(<Listener />);
      await tick(10);
      app.stdin.write("\r");
      const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
      for (let i = 0; i < 8; i++) {
        await tick(30);
        stdin.write("\r");
      }
      await tick(20);
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("deliberate Enter after release works", async () => {
      const onAnswer = vi.fn();
      const app = render(<Listener />);
      await tick(10);
      app.stdin.write("\r");
      const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
      for (let i = 0; i < 3; i++) {
        await tick(30);
        stdin.write("\r");
      }
      await tick(200);
      expect(onAnswer).not.toHaveBeenCalled();
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
    });

    it("never answers with an Enter first pressed in the guard time and then held", async () => {
      const onAnswer = vi.fn();
      const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} />);
      await tick(100);
      stdin.write("\r");
      // Typematic repeats until 400 ms past the guard.
      const until = Date.now() + 700;
      while (Date.now() < until) {
        await tick(33);
        stdin.write("\r");
      }
      await tick(20);
      expect(onAnswer).not.toHaveBeenCalled();
      await tick(200);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
    });

    it("takes an Enter long after an earlier one", async () => {
      const onAnswer = vi.fn();
      const app = render(<Listener />);
      await tick(10);
      app.stdin.write("\r");
      await tick(200);
      const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
    });
  });

  it("ignores pasted text, digits inside a chunk and a chunk-trailing Enter", async () => {
    const onAnswer = vi.fn();
    const { stdin } = render(<PermissionPrompt request={shell(true)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(10);
    for (const chunk of ["1\r", "abc\r", "x\r\ny", "\x1b[200~1\r\x1b[201~", "\x1b[200~2\x1b[201~", "12"]) {
      stdin.write(chunk);
      await tick(20);
    }
    expect(onAnswer).not.toHaveBeenCalled();
    // Typed state: a digit is more typing (R18); only an arrow makes Enter answer.
    stdin.write("2");
    await tick(150);
    stdin.write("\r");
    await tick(20);
    expect(onAnswer).not.toHaveBeenCalled();
    stdin.write("\x1b[B");
    await tick(150);
    stdin.write("\r");
    await tick(20);
    expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
  });

  it("ignores pasted text in the reason", async () => {
    const onAnswer = vi.fn();
    const { stdin, lastFrame } = render(<PermissionPrompt request={shell(false)} width={80} onAnswer={onAnswer} guardMs={0} />);
    await tick(150);
    stdin.write("3");
    await tick(30);
    stdin.write("\r");
    await tick(30);
    stdin.write("\x1b[200~evil\r\x1b[201~");
    await tick(30);
    stdin.write("ok\r");
    await tick(30);
    expect(lastFrame()).not.toContain("evil");
    expect(onAnswer).not.toHaveBeenCalled();
    stdin.write("\r");
    await tick(20);
    expect(onAnswer).toHaveBeenCalledWith({ option: "deny", reason: "ok" });
  });

  it("cleans control characters out of option labels", () => {
    const req: PromptRequest = { ...shell(false), options: [{ value: "once", label: "Allow \x1b[31mred\u009b once" }, { value: "deny", label: "Deny" }] };
    const frame = render(<PermissionPrompt request={req} width={80} onAnswer={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("1. Allow [31mred once");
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

  describe("a detail longer than the space it has", () => {
    const long = (n: number): PromptRequest => ({
      ...shell(true),
      detail: Array.from({ length: n }, (_, i) => `echo line${i + 1}`).join("\n"),
    });
    const PGDN = "\x1b[6~";
    const PGUP = "\x1b[5~";

    it("shows a scroll hint and hides the allow options until the end has been seen", () => {
      const frame = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame).toContain("echo line1");
      expect(frame).not.toContain("echo line30");
      expect(frame).toMatch(/PgUp\/PgDn to read all · \d+\/30 lines/);
      expect(frame).not.toContain("Allow once");
      expect(frame).toContain("1. Deny");
      expect(frame).toContain("2. Deny and tell it why");
    });

    it("keeps the prompt within maxRows", () => {
      const frame = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThanOrEqual(14);
    });

    it("denies on Enter while the detail is cut", async () => {
      const onAnswer = vi.fn();
      const { stdin } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
    });

    it("cannot allow by number while the detail is cut", async () => {
      const onAnswer = vi.fn();
      const { stdin } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      stdin.write("3");
      await tick(150);
      expect(onAnswer).not.toHaveBeenCalled();
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
    });

    it("after reaching the end selection stays on Deny", async () => {
      const onAnswer = vi.fn();
      const { stdin, lastFrame } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      for (let i = 0; i < 10; i++) {
        stdin.write(PGDN);
        await tick(10);
      }
      expect(lastFrame()).toContain("1. Allow once");
      expect(lastFrame()).toMatch(/\S 3\. Deny/);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
    });

    it("once unlocked, typing ahead after a digit goes back to Deny and Enter waits for a move", async () => {
      const onAnswer = vi.fn();
      const { stdin, lastFrame } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      for (let i = 0; i < 10; i++) {
        stdin.write(PGDN);
        await tick(10);
      }
      await tick(150);
      for (const ch of "1. fix") {
        stdin.write(ch);
        await tick(15);
      }
      expect(lastFrame()).toMatch(/\S 3\. Deny/);
      await tick(150);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).not.toHaveBeenCalled();
      expect(lastFrame()).toContain("Your typing went to this prompt.");
      expect(lastFrame()).toContain("1. Allow once");
      stdin.write("\x1b[A");
      await tick(150);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
    });

    it("allow options are selectable by arrow and number once unlocked", async () => {
      const onAnswer = vi.fn();
      const { stdin } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      for (let i = 0; i < 10; i++) {
        stdin.write(PGDN);
        await tick(10);
      }
      stdin.write("\x1b[A");
      await tick(10);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "always" });
      const second = vi.fn();
      const r = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={second} guardMs={0} />);
      await tick(10);
      for (let i = 0; i < 10; i++) {
        r.stdin.write(PGDN);
        await tick(10);
      }
      r.stdin.write("1");
      await tick(150);
      expect(second).not.toHaveBeenCalled();
      r.stdin.write("\r");
      await tick(20);
      expect(second).toHaveBeenCalledWith({ option: "once" });
    });

    it("resize unlock resets to Deny", async () => {
      const onAnswer = vi.fn();
      const { stdin, rerender, lastFrame } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      stdin.write("\x1b[B");
      await tick(10);
      expect(lastFrame()).toMatch(/\S 2\. Deny and tell it why/);
      rerender(<PermissionPrompt request={long(30)} width={80} maxRows={60} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      expect(lastFrame()).toContain("1. Allow once");
      expect(lastFrame()).toMatch(/\S 3\. Deny/);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "deny" });
    });

    it("offers allow once the end has been scrolled to, even after scrolling back up", async () => {
      const onAnswer = vi.fn();
      const { stdin, lastFrame } = render(<PermissionPrompt request={long(30)} width={80} maxRows={14} onAnswer={onAnswer} guardMs={0} />);
      await tick(10);
      for (let i = 0; i < 10; i++) {
        stdin.write(PGDN);
        await tick(10);
      }
      expect(lastFrame()).toContain("echo line30");
      expect(lastFrame()).toContain("30/30 lines");
      expect(lastFrame()).toContain("1. Allow once");
      stdin.write(PGUP);
      await tick(10);
      expect(lastFrame()).toContain("1. Allow once");
      stdin.write("1");
      await tick(150);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "once" });
    });

    it("wraps a long single line within the cap", () => {
      const req: PromptRequest = { ...shell(true), detail: "x".repeat(2000) };
      const frame = render(<PermissionPrompt request={req} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThanOrEqual(14);
      expect(frame).toMatch(/PgUp\/PgDn to read all/);
      expect(frame).not.toContain("Allow once");
    });

    it("cuts a long diff the same way", () => {
      const detail = "--- a\n+++ a\n@@ -1 +1,40 @@\n" + Array.from({ length: 40 }, (_, i) => `+new${i + 1}`).join("\n");
      const req: PromptRequest = {
        kind: "edit",
        title: "Edit a",
        detail,
        options: [
          { value: "once", label: "Allow once" },
          { value: "session", label: "Allow all edits this session" },
          { value: "deny", label: "Deny" },
        ],
      };
      const frame = render(<PermissionPrompt request={req} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame).not.toContain("+new40");
      expect(frame).not.toContain("Allow all edits");
      expect(frame).toMatch(/\/41 lines/);
    });

    it("typing never cuts a detail that just fits", async () => {
      // The longest detail that fits uncut in 14 rows.
      let n = 1;
      while (!(render(<PermissionPrompt request={long(n + 1)} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "").includes("PgUp/PgDn")) n++;
      const { stdin, lastFrame } = render(<PermissionPrompt request={long(n)} width={80} maxRows={14} onAnswer={() => {}} guardMs={0} />);
      expect(lastFrame()).not.toContain("PgUp/PgDn");
      expect(lastFrame()).toContain("1. Allow once");
      await tick(150);
      stdin.write("x");
      await tick(30);
      expect(lastFrame()).toContain("Your typing went to this prompt.");
      expect(lastFrame()).not.toContain("PgUp/PgDn");
      expect(lastFrame()).toContain("1. Allow once");
      expect(lastFrame()).toContain(`echo line${n}`);
      expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(14);
    });

    it("needs no scrolling when everything fits", () => {
      const frame = render(<PermissionPrompt request={long(3)} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame).not.toContain("PgUp/PgDn");
      expect(frame).toContain("1. Allow once");
    });
  });

  describe("the undo prompt", () => {
    const undo = (lines: number): PromptRequest => ({
      kind: "undo",
      title: "a.txt was changed by hand after the agent's edit. Put back the version from before the turn?",
      detail: `--- a.txt\n+++ a.txt\n@@ -1,${lines} +1 @@\n${Array.from({ length: lines }, (_, i) => `-hand ${i + 1}\n`).join("")}+original\n`,
      options: [
        { value: "restore", label: "Restore anyway" },
        { value: "skip", label: "Skip this file" },
        { value: "cancel", label: "Cancel" },
      ],
    });

    it("shows the diff and its three options, Skip selected; no 'tell it why'", async () => {
      const onAnswer = vi.fn();
      const { stdin, lastFrame } = render(<PermissionPrompt request={undo(1)} width={100} onAnswer={onAnswer} guardMs={0} />);
      const frame = lastFrame() ?? "";
      expect(frame).toContain("changed by hand");
      expect(frame).toContain("-hand 1");
      expect(frame).toContain("+original");
      expect(frame).toContain("1. Restore anyway");
      expect(frame).toContain("2. Skip this file");
      expect(frame).toContain("3. Cancel");
      expect(frame).not.toContain("tell it why");
      await tick(10);
      stdin.write("\r");
      await tick(20);
      expect(onAnswer).toHaveBeenCalledWith({ option: "skip" });
    });

    it("offers Restore anyway only once the whole diff has been seen", () => {
      const frame = render(<PermissionPrompt request={undo(30)} width={80} maxRows={14} onAnswer={() => {}} />).lastFrame() ?? "";
      expect(frame).not.toContain("Restore anyway");
      expect(frame).toContain("1. Skip this file");
      expect(frame).toContain("2. Cancel");
    });
  });
});
