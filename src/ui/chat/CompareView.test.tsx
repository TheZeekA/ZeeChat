import { vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import type { Message } from "../../engine/types";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("shiki", () => ({
  codeToHtml: vi.fn(async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`),
}));

import { MessageList } from "./MessageList";
import { useChat, type ChatLive } from "../../stores/chat";
import { buildTree, branchInfo, pathTo } from "../../engine/tree";

const msg = (id: string, role: Message["role"], parentId: string | undefined, createdAt: number, text: string, meta?: Message["meta"]): Message => ({
  id,
  conversationId: "c1",
  role,
  parts: [{ type: "text", text }],
  createdAt,
  ...(parentId ? { parentId } : {}),
  ...(meta ? { meta } : {}),
});

const group = (model: string, extra: Message["meta"] = {}): Message["meta"] => ({
  compareGroup: "g1",
  model,
  provider: "Prov",
  tokensOut: 12,
  durationMs: 1500,
  ...extra,
});

const keepReply = vi.fn().mockResolvedValue(undefined);

/** Puts `nodes` on screen showing `leafId`'s branch, and renders the list. */
function show(nodes: Message[], leafId: string, extra: { streaming?: boolean; liveById?: Record<string, ChatLive>; comparing?: ReturnType<typeof useChat.getState>["comparing"] } = {}) {
  const tree = buildTree(nodes);
  const messages = pathTo(tree, leafId);
  useChat.setState({
    activeId: "c1",
    nodes,
    messages,
    leafId,
    branches: branchInfo(tree, messages),
    streaming: extra.streaming ?? false,
    liveById: extra.liveById ?? {},
    comparing: extra.comparing,
    keepReply,
  } as never);
  return render(<MessageList messages={messages} streaming={extra.streaming ?? false} />);
}

const base = [
  msg("u1", "user", undefined, 1, "Question?"),
  msg("r-m1", "assistant", "u1", 2, "Answer from m1", group("m1")),
  msg("r-claude", "assistant", "u1", 3, "Answer from claude", group("claude", { tokensOut: 40 })),
];

beforeEach(() => keepReply.mockClear());

test("the latest compare group renders side by side with model headers, stats and Keep this one", () => {
  show(base, "r-m1");
  const view = screen.getByTestId("compare-view");
  const m1 = within(view).getByRole("region", { name: "Reply from m1" });
  const claude = within(view).getByRole("region", { name: "Reply from claude" });
  expect(within(m1).getByText("Answer from m1")).toBeInTheDocument();
  expect(within(claude).getByText("Answer from claude")).toBeInTheDocument();
  expect(within(m1).getByTestId("message-stats")).toHaveTextContent("12 tokens");
  expect(within(claude).getByTestId("message-stats")).toHaveTextContent("40 tokens");
  // The question shows once above the columns; no version navigator inside them.
  expect(screen.getAllByText("Question?")).toHaveLength(1);
  expect(within(view).queryByRole("group", { name: "Versions" })).not.toBeInTheDocument();

  fireEvent.click(within(claude).getByRole("button", { name: /keep this one/i }));
  expect(keepReply).toHaveBeenCalledWith("r-claude");
});

test("while streaming: per-column streaming state, queued columns, Keep disabled", () => {
  const live: ChatLive = { startedAt: Date.now(), local: false, maybeLoading: false, reasoningControl: false };
  const nodes = [base[0], { ...base[1], parts: [] }];
  show(nodes, "r-m1", {
    streaming: true,
    liveById: { "r-m1": live },
    comparing: {
      groupId: "g1",
      anchorId: "u1",
      runs: [
        { providerId: "p1", modelId: "m1", label: "m1", messageId: "r-m1" },
        { providerId: "po", modelId: "qwen3", label: "Qwen 3" },
      ],
    },
  });
  const view = screen.getByTestId("compare-view");
  const queued = within(view).getByRole("region", { name: "Reply from Qwen 3" });
  expect(within(queued).getByText(/waiting to start/i)).toBeInTheDocument();
  const m1 = within(view).getByRole("region", { name: "Reply from m1" });
  expect(within(m1).queryByTestId("message-stats")).not.toBeInTheDocument(); // still streaming
  expect(within(m1).getByRole("button", { name: /keep this one/i })).toBeDisabled();
});

test("a kept group and older groups render as normal branches", () => {
  const kept = base.map((m) => (m.id === "r-claude" ? { ...m, meta: group("claude", { compareKept: true }) } : m));
  const { unmount } = show(kept, "r-claude");
  expect(screen.queryByTestId("compare-view")).not.toBeInTheDocument();
  expect(screen.getByText("Answer from claude")).toBeInTheDocument();
  expect(screen.queryByText("Answer from m1")).not.toBeInTheDocument();
  expect(screen.getByRole("group", { name: "Versions" })).toHaveTextContent("2 / 2");
  unmount();

  show([...base, msg("u2", "user", "r-m1", 4, "Follow-up"), msg("a2", "assistant", "u2", 5, "Plain reply")], "a2");
  expect(screen.queryByTestId("compare-view")).not.toBeInTheDocument();
  expect(screen.getByText("Answer from m1")).toBeInTheDocument();
  expect(screen.getByText("Plain reply")).toBeInTheDocument();
});

test("every column has copy, read aloud and a regenerate that uses its own model", () => {
  const regenerateCompared = vi.fn().mockResolvedValue(undefined);
  show(base, "r-m1");
  useChat.setState({ regenerateCompared } as never);
  const view = screen.getByTestId("compare-view");
  for (const name of ["Reply from m1", "Reply from claude"]) {
    const col = within(view).getByRole("region", { name });
    expect(within(col).getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    expect(within(col).getByRole("button", { name: /read aloud/i })).toBeInTheDocument();
  }
  fireEvent.click(within(within(view).getByRole("region", { name: "Reply from claude" })).getByRole("button", { name: "Regenerate response" }));
  expect(regenerateCompared).toHaveBeenCalledWith("r-claude");
});
