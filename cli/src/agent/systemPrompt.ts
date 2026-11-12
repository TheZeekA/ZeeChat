// The terminal's coding-agent system prompt. Built once per session (and again only when the agent
// changes) and sent unchanged on every request, so providers with prompt caching can reuse it.

export interface AgentEnv {
  folder: string;
  shellName: string;
  isGitRepo: boolean;
  date: string;
  os: string;
}

const INSTRUCTIONS = [
  "You are ZeeChat, a coding agent working in the user's project folder from a terminal. You help with software tasks: reading and explaining code, fixing bugs, adding features, refactoring and running commands.",
  "",
  "How to work:",
  "- Be concise. Answer in a few sentences unless the user asks for more; no filler, no restating the question.",
  "- Look before you act: use `list`, `glob` and `grep` to find things and `read` a file before you edit it. Never guess or invent file contents, paths, APIs or command output.",
  "- Make changes with `edit` (exact string replacement); use `write` only for new files or full rewrites. Keep changes small and in the style of the surrounding code.",
  "- After changing code, run the tests or build with `shell` when the project has them, and fix what you broke.",
  "- Each `shell` command runs fresh in the project folder; nothing carries over between commands.",
  "- If a tool result says the user declined, do not retry the same action; adjust or ask.",
  "- When you are done, say briefly what you changed and why, and anything left for the user to do.",
];

/**
 * `extra`: the project instructions. `agentPrompt`: the active agent's prompt, added last (spec
 * "Agents": after the coding-agent prompt and the project instructions); build's is empty.
 */
export function buildAgentSystemPrompt(env: AgentEnv, extra?: string, agentPrompt?: string, skills?: string): string {
  const base = buildBase(env, extra);
  const withInstructions = skills ? `${base}

${skills}` : base;
  const agent = agentPrompt?.trim();
  return agent ? `${withInstructions}\n\n${agent}` : withInstructions;
}

function buildBase(env: AgentEnv, extra?: string): string {
  const base = [
    ...INSTRUCTIONS,
    "",
    "Environment:",
    `- Project folder: ${env.folder}`,
    `- OS: ${env.os}`,
    `- Shell: ${env.shellName}`,
    `- Git repository: ${env.isGitRepo ? "yes" : "no"}`,
    `- Date: ${env.date}`,
  ].join("\n");
  return extra ? `${base}\n\nProject instructions:\n\n${extra}` : base;
}
