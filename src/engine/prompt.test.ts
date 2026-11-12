import { vi } from "vitest";
import { buildSystemPrompt, stableToolDefinitions, TOOL_GUIDANCE } from "./prompt";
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

test("tool guidance tells the model when to create files", () => {
  expect(TOOL_GUIDANCE).toContain(
    "Use create_file when the user asks for a document, spreadsheet, presentation, image or file; write PDF/Word content as Markdown.",
  );
  // A project chat gets the same, byte-stable prompt (project context goes through retrieval).
  const projectChat: Conversation = { ...conv, projectId: "p1" };
  expect(buildSystemPrompt(DEFAULT_SETTINGS, projectChat, true)).toBe(buildSystemPrompt(DEFAULT_SETTINGS, conv, true));
});

describe("cache-friendly prompt", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("the system prompt is byte-identical over time (no dates or counters)", () => {
    const s = { ...DEFAULT_SETTINGS, customInstructions: "Be terse." };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const a = buildSystemPrompt(s, conv, true);
    vi.setSystemTime(new Date("2027-06-15T13:45:00Z"));
    const b = buildSystemPrompt(s, conv, true);
    expect(b).toBe(a);
    expect(a).not.toMatch(/202[67]/);
  });

  test("tool definitions are sorted by name with stable key order", () => {
    const defs = [
      { name: "web_search", description: "s", parameters: { type: "object", properties: { q: { type: "string", description: "x" } }, required: ["q"] } },
      { name: "calculator", description: "c", parameters: { required: ["e"], properties: { e: { description: "y", type: "string" } }, type: "object" } },
    ];
    const out = stableToolDefinitions(defs);
    expect(out.map((d) => d.name)).toEqual(["calculator", "web_search"]);
    expect(JSON.stringify(out[0].parameters)).toBe('{"properties":{"e":{"description":"y","type":"string"}},"required":["e"],"type":"object"}');
    // Same content in a different construction order serialises identically.
    const reordered = stableToolDefinitions([...defs].reverse().map((d) => ({ parameters: d.parameters, description: d.description, name: d.name })));
    expect(JSON.stringify(reordered)).toBe(JSON.stringify(out));
    expect(defs[0].name).toBe("web_search"); // input untouched
  });
});
