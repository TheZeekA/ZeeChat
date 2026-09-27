import { buildSystemPrompt, TOOL_GUIDANCE } from "./prompt";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import type { Conversation } from "./types";

const conv: Conversation = {
  id: "c",
  title: "New chat",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p",
  modelId: "m",
  pinned: false,
  archived: false,
};

test("returns undefined when nothing to say", () => {
  expect(buildSystemPrompt(DEFAULT_SETTINGS, conv, false)).toBeUndefined();
});

test("joins custom instructions, conversation prompt and tool guidance", () => {
  const s = { ...DEFAULT_SETTINGS, customInstructions: "Be terse." };
  const c = { ...conv, systemPrompt: "You are a pirate." };
  expect(buildSystemPrompt(s, c, true)).toBe(`Be terse.\n\nYou are a pirate.\n\n${TOOL_GUIDANCE}`);
  expect(buildSystemPrompt(s, c, false)).toBe("Be terse.\n\nYou are a pirate.");
});
