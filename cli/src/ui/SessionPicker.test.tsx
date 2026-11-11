import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../sessions/store";
import { SessionPicker } from "./SessionPicker";
import { tick } from "./testkit";

const NOW = 1_700_000_000_000;
const meta = (id: string, title: string, ageMs: number, count = 4): SessionMeta => ({
  id,
  file: `C:\d\${id}.json`,
  title,
  updatedAt: NOW - ageMs,
  providerId: "p1",
  modelId: "m1",
  messageCount: count,
  preview: { user: "", assistant: "" },
});
const list = [meta("aaaaaa1", "Fix the login bug", 2 * 3_600_000, 12), meta("bbbbbb2", "Add dark mode", 3 * 86_400_000, 3), meta("cccccc3", "Refactor the store", 60_000)];
const name = (id: string) => (id === "p1" ? "Local" : id);

const setup = (extra: Partial<Parameters<typeof SessionPicker>[0]> = {}) => {
  const onPick = vi.fn();
  const onRemove = vi.fn();
  const onCancel = vi.fn();
  const r = render(<SessionPicker sessions={list} now={NOW} providerName={name} width={100} onPick={onPick} onRemove={onRemove} onCancel={onCancel} {...extra} />);
  return { ...r, onPick, onRemove, onCancel };
};

describe("SessionPicker", () => {
  it("shows title, age, provider/model and message count for each session", () => {
    const frame = setup().lastFrame() ?? "";
    expect(frame).toContain("Fix the login bug");
    expect(frame).toContain("2h ago");
    expect(frame).toContain("3d ago");
    expect(frame).toContain("Local/m1");
    expect(frame).toContain("12 messages");
    expect(frame).toContain("3 messages");
  });

  it("says when there are no sessions", () => {
    expect(setup({ sessions: [] }).lastFrame()).toContain("No earlier sessions");
  });

  it("/ filters by title", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("/");
    await tick(10);
    stdin.write("dark");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Add dark mode");
    expect(frame).not.toContain("Fix the login bug");
  });

  it("Enter picks the selected session", async () => {
    const { stdin, onPick } = setup();
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onPick).toHaveBeenCalledWith("bbbbbb2");
  });

  it("d asks before deleting; y deletes, anything else keeps it", async () => {
    const { stdin, lastFrame, onRemove } = setup();
    await tick(10);
    stdin.write("d");
    await tick();
    expect(lastFrame()).toContain('Delete "Fix the login bug"? y/n');
    stdin.write("n");
    await tick();
    expect(onRemove).not.toHaveBeenCalled();
    stdin.write("d");
    await tick(10);
    stdin.write("y");
    await tick();
    expect(onRemove).toHaveBeenCalledWith("aaaaaa1");
  });

  it("d on the open session is refused", async () => {
    const { stdin, lastFrame, onRemove } = setup({ currentId: "aaaaaa1" });
    await tick(10);
    stdin.write("d");
    await tick();
    expect(lastFrame()).toContain("That session is open; start a /new one first.");
    stdin.write("y");
    await tick();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("Esc closes", async () => {
    const { stdin, onCancel } = setup();
    await tick(10);
    stdin.write("\x1b");
    await tick();
    expect(onCancel).toHaveBeenCalled();
  });
});
