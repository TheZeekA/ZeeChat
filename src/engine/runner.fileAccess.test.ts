// "May the model look at your files?": runTurn asks once per reply before Workspace file tools read
// existing files in a chat outside a project.

import { FILE_ACCESS_DENIED, type FileAccessDecision, type FileAccessRequest } from "./fileAccess";
import { runTurn, type RunnerDeps } from "./runner";
import { DEFAULT_SETTINGS, mergeSettings } from "./settingsDefaults";
import type { Conversation, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "./types";
import type { Tool } from "./tools/types";

const conv: Conversation = { id: "c", title: "New chat", createdAt: 1, updatedAt: 1, providerId: "p", modelId: "m", pinned: false, archived: false };
const cfg: ProviderConfig = { id: "p", kind: "openai", name: "Fake", baseUrl: "http://x", hasApiKey: false, enabled: true, models: [] };
const user: Message = { id: "u1", conversationId: "c", role: "user", createdAt: 10, parts: [{ type: "text", text: "what's in my files?" }] };

function fakeAdapter(scripts: StreamEvent[][]): ProviderAdapter {
  let call = 0;
  return {
    kind: "openai",
    listModels: async () => [],
    async *chat() {
      for (const e of scripts[Math.min(call++, scripts.length - 1)]) yield e;
    },
  };
}

/** A Workspace file tool (gated) or a same-named tool from elsewhere (the terminal's own read_file). */
function fileTool(name: string, workspace = true) {
  const runs: Array<Record<string, unknown>> = [];
  const tool: Tool = {
    definition: { name, description: name, parameters: { type: "object", properties: { path: { type: "string" } } } },
    ...(workspace ? { workspaceFiles: true as const } : {}),
    async run(args) {
      runs.push(args);
      return `ran ${name} ${String(args.path ?? "")}`;
    },
  };
  return { tool, runs };
}

const calls = (...cs: Array<[id: string, name: string, args: Record<string, unknown>]>): StreamEvent[] => [
  ...cs.map(([id, name, args], index): StreamEvent => ({ type: "tool_call", index, id, name, argsDelta: JSON.stringify(args) })),
  { type: "done", finishReason: "tool_calls" },
];
const answer: StreamEvent[] = [{ type: "text", delta: "done" }, { type: "done", finishReason: "stop" }];

function deps(adapter: ProviderAdapter, over: Partial<RunnerDeps> = {}): RunnerDeps {
  let ids = 0;
  return {
    adapter,
    cfg,
    settings: DEFAULT_SETTINGS,
    conv,
    messages: [user],
    tools: [],
    onAssistant: () => {},
    onToolMessage: () => {},
    persist: async () => {},
    signal: new AbortController().signal,
    now: () => 1000,
    newId: () => `id${++ids}`,
    ...over,
  };
}

function asker(decision: FileAccessDecision) {
  const requests: FileAccessRequest[] = [];
  return { requests, requestFileAccess: async (r: FileAccessRequest) => (requests.push(r), decision) };
}

const toolResults = (msgs: Message[]) => msgs.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [p.content] : [])));

test("asks once for a batch of file calls, then runs them", async () => {
  const read = fileTool("read_file");
  const list = fileTool("list_files");
  const a = asker("once");
  await runTurn(
    deps(fakeAdapter([calls(["c1", "list_files", {}], ["c2", "read_file", { path: "a.pdf" }], ["c3", "read_file", { path: "b.pdf" }]), answer]), {
      tools: [read.tool, list.tool],
      requestFileAccess: a.requestFileAccess,
    }),
  );
  expect(a.requests).toHaveLength(1);
  // The question names every file call in the batch, not just the first.
  expect(a.requests[0]).toEqual({ callId: "c1", tools: ["list_files", "read_file"], paths: ["a.pdf", "b.pdf"] });
  expect(read.runs.map((r) => r.path)).toEqual(["a.pdf", "b.pdf"]);
  expect(list.runs).toHaveLength(1);
});

test("'once' covers this reply only: the next reply asks again", async () => {
  const read = fileTool("read_file");
  const a = asker("once");
  const run = () =>
    runTurn(deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), calls(["c2", "read_file", { path: "b.pdf" }]), answer]), { tools: [read.tool], requestFileAccess: a.requestFileAccess }));
  await run();
  expect(a.requests).toHaveLength(1); // the second round of the same reply didn't ask
  await run();
  expect(a.requests).toHaveLength(2);
});

test("'chat' grants the chat and stops asking", async () => {
  const read = fileTool("read_file");
  const a = asker("chat");
  let granted = 0;
  await runTurn(
    deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), answer]), {
      tools: [read.tool],
      requestFileAccess: a.requestFileAccess,
      onFileAccessGranted: () => void granted++,
    }),
  );
  expect(granted).toBe(1);
  expect(read.runs).toHaveLength(1);
});

test("deny: the tool never runs and the model is told to ask instead, for every file call in the reply", async () => {
  const read = fileTool("read_file");
  const a = asker("deny");
  const tools: Message[] = [];
  await runTurn(
    deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), calls(["c2", "read_file", { path: "b.pdf" }]), answer]), {
      tools: [read.tool],
      requestFileAccess: a.requestFileAccess,
      onToolMessage: (m) => void tools.push(m),
    }),
  );
  expect(read.runs).toHaveLength(0);
  expect(a.requests).toHaveLength(1);
  expect(toolResults(tools)).toEqual([FILE_ACCESS_DENIED, FILE_ACCESS_DENIED]);
});

test("without a requestFileAccess hook, file reads are denied", async () => {
  const read = fileTool("read_file");
  await runTurn(deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), answer]), { tools: [read.tool] }));
  expect(read.runs).toHaveLength(0);
});

test("never asks in a project chat, when granted for the chat, or with the setting off", async () => {
  for (const over of [
    { conv: { ...conv, projectId: "p1" } },
    { conv: { ...conv, params: { fileAccess: "allow" as const } } },
    { settings: mergeSettings(DEFAULT_SETTINGS, { tools: { workspace: { askBeforeReading: false } } }) },
  ]) {
    const read = fileTool("read_file");
    const a = asker("deny");
    await runTurn(deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), answer]), { tools: [read.tool], requestFileAccess: a.requestFileAccess, ...over }));
    expect(a.requests).toHaveLength(0);
    expect(read.runs).toHaveLength(1);
  }
});

test("files this chat created, and tools that aren't Workspace file tools, are not gated", async () => {
  const create = fileTool("create_file");
  const read = fileTool("read_file");
  const terminalRead = fileTool("read_file", false);
  const made = `${JSON.stringify({ ok: true, action: "created", fileId: "f", name: "plan.md", relPath: "plan.md", project: null })}\nCreated.`;
  const earlier: Message = { id: "t0", conversationId: "c", role: "tool", createdAt: 5, parts: [{ type: "tool_result", toolCallId: "x", name: "create_file", content: made }] };
  const a = asker("deny");
  await runTurn(deps(fakeAdapter([calls(["c1", "read_file", { path: "plan.md" }]), answer]), { tools: [create.tool, read.tool], messages: [earlier, user], requestFileAccess: a.requestFileAccess }));
  await runTurn(deps(fakeAdapter([calls(["c2", "read_file", { path: "src/x.ts" }]), answer]), { tools: [terminalRead.tool], requestFileAccess: a.requestFileAccess }));
  expect(a.requests).toHaveLength(0);
  expect(read.runs).toHaveLength(1);
  expect(terminalRead.runs).toHaveLength(1);
});

test("the call shows as waiting while the user decides", async () => {
  const read = fileTool("read_file");
  const statuses: string[] = [];
  await runTurn(
    deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), answer]), {
      tools: [read.tool],
      requestFileAccess: async () => "once",
      onAssistant: (m) => {
        const p = m.parts.find((x) => x.type === "tool_call");
        if (p?.type === "tool_call" && statuses[statuses.length - 1] !== p.status) statuses.push(p.status);
      },
    }),
  );
  expect(statuses).toContain("waiting");
});

test("stopping while the user decides ends the turn (no hang) and runs nothing", async () => {
  const read = fileTool("read_file");
  const ctl = new AbortController();
  const final = await runTurn(
    deps(fakeAdapter([calls(["c1", "read_file", { path: "a.pdf" }]), answer]), {
      tools: [read.tool],
      signal: ctl.signal,
      requestFileAccess: () => {
        setTimeout(() => ctl.abort(), 0);
        return new Promise<FileAccessDecision>(() => {}); // never answered
      },
    }),
  );
  expect(final.meta?.finishReason).toBe("aborted");
  expect(read.runs).toHaveLength(0);
});
