// `/skills` on the full screen: opens the view; a change leaves its notice in the transcript.

import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { ModelRef } from "../config/state";
import { App, type ModelChoice } from "./App";
import { PromptBridge } from "./promptBridge";
import { SKILL_CHANGE_NOTICE, type SkillsBackend } from "./SkillsView";
import { tick } from "./testkit";

const MODEL: ModelRef = { providerId: "p1", modelId: "m1" };
const MODELS: ModelChoice[] = [{ ref: MODEL, label: "m1", provider: "Local" }];

function setup(withSkills = true) {
  let off = false;
  const skills: SkillsBackend = {
    index: { search: () => [], ensure: async () => ({ warnings: [], rateLimited: false }) },
    installer: {
      installed: () => ({}),
      recordProblem: () => undefined,
      preview: vi.fn(),
      resolveLink: vi.fn(),
      install: vi.fn(),
      planUpdate: vi.fn(),
      applyUpdate: vi.fn(),
      remove: vi.fn(),
    },
    load: () => ({ skills: [{ name: "pdf", description: "PDFs", scope: "user", dir: "C:\\s\\pdf", enabled: !off }], notOffered: [], warnings: [] }),
    disabled: () => (off ? ["pdf"] : []),
    setEnabled: vi.fn(async (_n: string, on: boolean) => {
      off = !on;
    }),
  };
  const session = { agent: { name: "build" }, async send() {}, stop: vi.fn(), setModel: vi.fn(), dispose: vi.fn(async () => {}) };
  const r = render(
    <App
      folder="G:\p"
      models={MODELS}
      initialModel={MODEL}
      createSession={() => session}
      prompts={new PromptBridge()}
      contextLimit={() => undefined}
      onExit={() => {}}
      {...(withSkills ? { skills } : {})}
    />,
  );
  return { ...r, skills };
}

async function line(stdin: { write(s: string): void }, text: string) {
  stdin.write(text);
  await tick(40);
  stdin.write("\r");
  await tick(80);
}

describe("/skills on the screen", () => {
  it("opens the view; a toggle then Esc leaves the notice in the transcript", async () => {
    const { stdin, lastFrame, skills } = setup();
    await tick(20);
    await line(stdin, "/skills");
    expect(lastFrame()).toContain("Installed");
    expect(lastFrame()).toMatch(/pdf\s+on\s+local/);
    stdin.write(" ");
    await tick(60);
    expect(skills.setEnabled).toHaveBeenCalledWith("pdf", false);
    stdin.write("\x1b");
    await tick(80);
    expect(lastFrame()).not.toContain(" Browse ");
    expect(lastFrame()).toContain(SKILL_CHANGE_NOTICE);
  });

  it("says so when skills aren't available", async () => {
    const { stdin, lastFrame } = setup(false);
    await tick(20);
    await line(stdin, "/skills");
    expect(lastFrame()).toContain("Skills aren't available here.");
  });
});
