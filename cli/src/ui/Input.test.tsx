import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { Input } from "./Input";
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
