// Prompts of the built-in agents (spec "Agents: build, plan and custom"). An agent's prompt is added
// after the coding-agent prompt and the project instructions.

/** build is round 1's behaviour: nothing is added. */
export const BUILD_PROMPT = "";

/** plan: read-only. The last sentence is the one the footer's Shift+Tab hint matches. */
export const PLAN_PROMPT = [
  "You are in plan mode. Do not change anything: do not edit or write files and do not run commands that change files, settings or the system.",
  "Investigate with the read-only tools (read, list, glob, grep and, where allowed, fetch and search) and read-only commands such as git status, git diff and git log.",
  "Then write a numbered plan: each step says what to change, in which files, and why, in the order you would do it. Name any risk or open question the user should settle first.",
  "Keep the plan short and concrete; leave out code unless a step needs it.",
  "End with exactly this sentence: Switch to build (Shift+Tab) when you're happy",
].join("\n");
