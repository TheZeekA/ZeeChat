// A resumed session's messages, as the transcript's entries. Tool messages are skipped: what a
// tool returned is already in the assistant message's tool_call part, which is what the screen shows.

import type { Message } from "../../../src/engine/types";
import type { Entry } from "./Transcript";

export function entriesFromMessages(messages: Message[]): Entry[] {
  const out: Entry[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
      out.push({ kind: "user", id: m.id, text });
    } else if (m.role === "assistant") {
      out.push({ kind: "assistant", id: m.id, msg: { ...m, parts: m.parts.map((p) => ({ ...p })) } });
    }
  }
  return out;
}
