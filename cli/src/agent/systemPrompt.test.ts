import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "./systemPrompt";

const env = { folder: "C:\\work\\proj", shellName: "PowerShell 7", isGitRepo: true, date: "2026-11-11", os: "Windows 11" };

describe("buildAgentSystemPrompt", () => {
  it("contains the folder, shell and environment", () => {
    const p = buildAgentSystemPrompt(env);
    expect(p).toContain("C:\\work\\proj");
    expect(p).toContain("PowerShell 7");
    expect(p).toContain("2026-11-11");
    expect(p).toContain("Windows 11");
    expect(p).toMatch(/git repository: yes/i);
    expect(buildAgentSystemPrompt({ ...env, isGitRepo: false })).toMatch(/git repository: no/i);
  });

  it("is identical across two calls with the same env", () => {
    expect(buildAgentSystemPrompt({ ...env })).toBe(buildAgentSystemPrompt({ ...env }));
  });

  it("tells the model how to work", () => {
    const p = buildAgentSystemPrompt(env);
    expect(p).toMatch(/read`? .* before (you )?edit/i);
    expect(p).toContain("`edit`");
    expect(p).toMatch(/run the tests/i);
  });
});

describe("buildAgentSystemPrompt with project instructions", () => {
  it("system prompt unchanged without instructions", () => {
    expect(buildAgentSystemPrompt(env, "")).toBe(buildAgentSystemPrompt(env));
    expect(buildAgentSystemPrompt(env, undefined)).toBe(buildAgentSystemPrompt(env));
  });

  it("appends the instructions after the environment", () => {
    const p = buildAgentSystemPrompt(env, "## AGENTS.md\n\nUse tabs.");
    expect(p.startsWith(buildAgentSystemPrompt(env))).toBe(true);
    expect(p.endsWith("\n\nProject instructions:\n\n## AGENTS.md\n\nUse tabs.")).toBe(true);
  });

  it("prompt identical across two builds", () => {
    expect(buildAgentSystemPrompt({ ...env }, "x")).toBe(buildAgentSystemPrompt({ ...env }, "x"));
  });
});

describe("buildAgentSystemPrompt with an agent prompt", () => {
  it("comes after the project instructions; an empty one changes nothing", () => {
    expect(buildAgentSystemPrompt(env, "Use tabs.", "")).toBe(buildAgentSystemPrompt(env, "Use tabs."));
    expect(buildAgentSystemPrompt(env, "Use tabs.", "Plan only.")).toBe(`${buildAgentSystemPrompt(env, "Use tabs.")}\n\nPlan only.`);
    expect(buildAgentSystemPrompt(env, undefined, "Plan only.")).toBe(`${buildAgentSystemPrompt(env)}\n\nPlan only.`);
  });
});

describe("buildAgentSystemPrompt with skills", () => {
  it("adds the section after the instructions and before the agent prompt; none without skills", () => {
    expect(buildAgentSystemPrompt(env, "I", "A", undefined)).toBe(buildAgentSystemPrompt(env, "I", "A"));
    expect(buildAgentSystemPrompt(env, "I", "A", "Skills:\n- x")).toBe(`${buildAgentSystemPrompt(env, "I")}\n\nSkills:\n- x\n\nA`);
  });
});
