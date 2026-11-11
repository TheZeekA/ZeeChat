import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { Input } from "./Input";
import { parseKey } from "./keybinds";
import { tick } from "./testkit";

function setup() {
  const onSubmit = vi.fn();
  const r = render(<Input active width={60} onSubmit={onSubmit} />);
  return { ...r, onSubmit };
}

describe("Input", () => {
  it("sends on Enter", async () => {
    const { stdin, onSubmit, lastFrame } = setup();
    await tick(10);
    stdin.write("h");
    stdin.write("i");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onSubmit).toHaveBeenCalledWith("hi");
    expect(lastFrame()).not.toContain("hi");
  });

  it("sends text and Enter that arrive in one chunk", async () => {
    const { stdin, onSubmit } = setup();
    await tick(10);
    stdin.write("hello\r");
    await tick();
    expect(onSubmit).toHaveBeenCalledWith("hello");
  });

  it("does not send empty input", async () => {
    const { stdin, onSubmit } = setup();
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("adds a newline with Ctrl+J", async () => {
    const { stdin, onSubmit } = setup();
    await tick(10);
    stdin.write("a");
    await tick(40);
    stdin.write("\n");
    await tick(10);
    stdin.write("b");
    await tick(40);
    stdin.write("\r");
    await tick();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("a\nb");
  });

  it("turns a trailing backslash into a newline", async () => {
    const { stdin, onSubmit } = setup();
    await tick(10);
    stdin.write("a\\");
    await tick(40);
    stdin.write("\r");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("b");
    await tick(40);
    stdin.write("\r");
    await tick();
    expect(onSubmit).toHaveBeenCalledWith("a\nb");
  });

  it("does not send a multi-line paste early", async () => {
    const { stdin, onSubmit, lastFrame } = setup();
    await tick(10);
    stdin.write("line one\r\nline two\r\nline three");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("line one");
    expect(frame).toContain("line three");
  });

  it("does not send a paste split right after a line break", async () => {
    const { stdin, onSubmit, lastFrame } = setup();
    await tick(10);
    stdin.write("first line\r");
    stdin.write("second line");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("second line");
  });

  it("does not send a bracketed paste", async () => {
    const { stdin, onSubmit, lastFrame } = setup();
    await tick(10);
    stdin.write("\x1b[200~one\rtwo\r\x1b[201~");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("two");
  });

  it("ignores keys while inactive", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Input active={false} width={60} onSubmit={onSubmit} />);
    await tick(10);
    stdin.write("zzz\r");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).not.toContain("zzz");
  });
});

describe("Up/Down and the transcript's focus", () => {
  const host = { invoke: async <T,>(): Promise<T> => ({ files: ["src/app.ts", "src/map.ts"], truncated: false }) as T };

  it("go to the transcript only while the box is empty, judged key by key within a chunk", async () => {
    const onEmptyArrow = vi.fn();
    const { stdin } = render(<Input active width={60} onSubmit={() => {}} onEmptyArrow={onEmptyArrow} />);
    await tick(10);
    stdin.write("\x1b[A");
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    expect(onEmptyArrow.mock.calls).toEqual([[-1], [1]]);
    stdin.write("x");
    await tick(10);
    stdin.write("\x1b[A");
    await tick(10);
    expect(onEmptyArrow).toHaveBeenCalledTimes(2);
    // Backspace and Up in one chunk: the box is empty by the time Up is read.
    stdin.write("\x1b[F");
    await tick(10);
    stdin.write("\x7f\x1b[A");
    await tick(10);
    expect(onEmptyArrow).toHaveBeenCalledTimes(3);
    // Enter and Up in one chunk: sent, then Up goes to the transcript.
    const onSubmit = vi.fn();
    const r2 = render(<Input active width={60} onSubmit={onSubmit} onEmptyArrow={onEmptyArrow} />);
    await tick(10);
    r2.stdin.write("hi");
    await tick(60);
    r2.stdin.write("\r\x1b[A");
    await tick(60);
    expect(onSubmit).toHaveBeenCalledWith("hi");
    expect(onEmptyArrow).toHaveBeenCalledTimes(4);
  });

  it("go to the file picker while it is open", async () => {
    const onEmptyArrow = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(<Input active width={60} onSubmit={onSubmit} onEmptyArrow={onEmptyArrow} files={{ root: "C:\\updown", host }} />);
    await tick(10);
    stdin.write("@");
    await tick(40);
    stdin.write("\x1b[B");
    await tick(20);
    stdin.write("\r");
    await tick(60);
    stdin.write("\r");
    await tick(60);
    expect(onEmptyArrow).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledWith(expect.stringMatching(/^@src\/map\.ts\s*$/));
  });
});

describe("Input with rebound keys", () => {
  const bound = (submit: string, newline: string) => {
    const onSubmit = vi.fn();
    const r = render(<Input active width={60} onSubmit={onSubmit} keybinds={{ submit: parseKey(submit)!, newline: parseKey(newline)! }} />);
    return { ...r, onSubmit };
  };

  it("submit on Ctrl+S: Enter adds a line, Ctrl+S sends", async () => {
    const { stdin, onSubmit } = bound("ctrl+s", "enter");
    await tick(10);
    stdin.write("hi");
    await tick(40);
    stdin.write("\r");
    await tick(40);
    stdin.write("there");
    await tick(40);
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("\x13");
    await tick();
    expect(onSubmit).toHaveBeenCalledWith("hi\nthere");
  });

  it("changing submit keeps paste safety: a pasted line break never sends", async () => {
    const { stdin, onSubmit, lastFrame } = bound("ctrl+j", "enter");
    await tick(10);
    // A paste split by the terminal: text, a lone line feed, more text, all at once.
    stdin.write("abc");
    stdin.write("\n");
    stdin.write("def");
    await tick();
    stdin.write("one\ntwo");
    await tick();
    stdin.write("\x1b[200~x\ny\n\x1b[201~");
    await tick();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("def");
    // A real Ctrl+J keypress on its own sends.
    await tick(40);
    stdin.write("\n");
    await tick();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toContain("abc\ndef");
  });
});
