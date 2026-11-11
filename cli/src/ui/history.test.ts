import { describe, expect, it } from "vitest";
import type { Message } from "../../../src/engine/types";
import { entriesFromMessages } from "./history";

const m = (id: string, role: Message["role"], parts: Message["parts"]): Message => ({ id, conversationId: "s", role, createdAt: 1, parts });

describe("entriesFromMessages", () => {
  it("rebuilds user and assistant entries, skipping tool messages", () => {
    const call = { type: "tool_call" as const, id: "c1", name: "shell", args: { command: "dir" }, status: "done" as const, result: "ok" };
    const messages = [
      m("u1", "user", [{ type: "text", text: "list " }, { type: "text", text: "files" }]),
      m("a1", "assistant", [call]),
      m("t1", "tool", [{ type: "text", text: "ok" }]),
      m("a2", "assistant", [{ type: "text", text: "Done." }]),
    ];
    const entries = entriesFromMessages(messages);
    expect(entries.map((e) => e.kind)).toEqual(["user", "assistant", "assistant"]);
    expect(entries[0]).toMatchObject({ kind: "user", text: "list files" });
    expect(entries[1]).toMatchObject({ kind: "assistant", id: "a1", msg: { parts: [call] } });
    expect(new Set(entries.map((e) => e.id)).size).toBe(3);
  });
});
