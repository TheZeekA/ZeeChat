import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { ModelPicker, type ModelChoice } from "./ModelPicker";
import { tick } from "./testkit";

const MODELS: ModelChoice[] = [
  { ref: { providerId: "a", modelId: "m1" }, label: "m1", provider: "Local", origin: "desktop" },
  { ref: { providerId: "a", modelId: "m2" }, label: "m2", provider: "Local", origin: "desktop" },
  { ref: { providerId: "settings:OR", modelId: "x/y" }, label: "x/y", provider: "OR", origin: "settings" },
];

describe("ModelPicker", () => {
  it("groups by provider and labels settings providers", async () => {
    const { lastFrame } = render(<ModelPicker models={MODELS} current={MODELS[0].ref} width={60} onPick={() => {}} onCancel={() => {}} />);
    await tick(10);
    const lines = (lastFrame() ?? "").split("\n").map((l) => l.trimEnd());
    expect(lines.slice(2)).toEqual(["Local", "> m1  (current)", "  m2", "OR (settings)", "  x/y"]);
  });

  it("keeps the group heading in view when scrolled, and filters by provider/model", async () => {
    const many: ModelChoice[] = Array.from({ length: 8 }, (_, i) => ({ ref: { providerId: "p", modelId: `m${i}` }, label: `m${i}`, provider: "Big" }));
    const onPick = vi.fn();
    const { lastFrame, stdin } = render(<ModelPicker models={many} current={many[7].ref} width={60} maxRows={4} onPick={onPick} onCancel={() => {}} />);
    await tick(10);
    const lines = (lastFrame() ?? "").split("\n").map((l) => l.trimEnd());
    expect(lines.slice(2)).toEqual(["Big", "  m5", "  m6", "> m7  (current)"]);
    stdin.write("big/m3");
    await tick(10);
    stdin.write("\r");
    await tick(10);
    expect(onPick).toHaveBeenCalledWith({ providerId: "p", modelId: "m3" });
  });

  it("with one row the selected model stays visible", async () => {
    const { lastFrame } = render(<ModelPicker models={MODELS} current={MODELS[1].ref} width={60} maxRows={1} onPick={() => {}} onCancel={() => {}} />);
    await tick(10);
    const lines = (lastFrame() ?? "").split("\n").map((l) => l.trimEnd());
    expect(lines.slice(2)).toEqual(["> m2  (current)"]);
  });
});
