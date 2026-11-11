import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { ThemePicker } from "./ThemePicker";
import { tick } from "./testkit";

const THEMES = ["scarlet", "ember", "ocean", "paper"];

function setup(current = "ember") {
  const onPreview = vi.fn<(name: string) => void>();
  const onPick = vi.fn<(name: string) => void>();
  const onCancel = vi.fn<() => void>();
  const r = render(<ThemePicker themes={THEMES} current={current} width={60} onPreview={onPreview} onPick={onPick} onCancel={onCancel} />);
  return { ...r, onPreview, onPick, onCancel };
}

describe("ThemePicker", () => {
  it("lists the themes with the current one selected", async () => {
    const { lastFrame } = setup();
    await tick(10);
    const lines = (lastFrame() ?? "").split("\n").map((l) => l.trimEnd());
    expect(lines[0]).toContain("Choose a theme");
    expect(lines.slice(1)).toEqual(["  scarlet", "> ember  (current)", "  ocean", "  paper"]);
  });

  it("theme picker previews and Esc restores", async () => {
    const { stdin, lastFrame, onPreview, onPick, onCancel } = setup();
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    expect(onPreview).toHaveBeenLastCalledWith("ocean");
    stdin.write("\x1b[B");
    await tick(10);
    expect(onPreview).toHaveBeenLastCalledWith("paper");
    expect(lastFrame()).toContain("> paper");
    stdin.write("\x1b[A");
    await tick(10);
    expect(onPreview).toHaveBeenLastCalledWith("ocean");
    stdin.write("\x1b");
    await tick(10);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("Enter keeps the highlighted theme", async () => {
    const { stdin, onPick, onCancel } = setup("scarlet");
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("\r");
    await tick(10);
    expect(onPick).toHaveBeenCalledWith("ember");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("a pasted line break never picks", async () => {
    const { stdin, onPick } = setup();
    await tick(10);
    stdin.write("x\r");
    await tick(10);
    expect(onPick).not.toHaveBeenCalled();
  });
});
