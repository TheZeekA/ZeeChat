// Accumulates streamed tool-call fragments (id/name once, argument JSON in pieces)
// and parses the arguments only once the stream is complete.

export interface ToolCallFragment {
  id?: string;
  name?: string;
  argsDelta: string;
  index?: number;
}

export interface CompletedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

interface Slot {
  key: string;
  order: number;
  id?: string;
  name?: string;
  args: string;
}

let counter = 0;
export const newCallId = () => `call_${Date.now().toString(36)}_${(counter++).toString(36)}`;

export function createToolCallAccumulator() {
  const slots = new Map<string, Slot>();
  let last: Slot | undefined;

  return {
    push(f: ToolCallFragment): void {
      let key: string;
      if (f.index !== undefined) key = `i:${f.index}`;
      else if (f.id) key = `id:${f.id}`;
      else if (last) key = last.key;
      else key = `i:0`;

      let slot = slots.get(key);
      if (!slot) {
        slot = { key, order: f.index ?? slots.size, args: "" };
        slots.set(key, slot);
      }
      if (f.id) slot.id = f.id;
      if (f.name) slot.name = f.name;
      slot.args += f.argsDelta ?? "";
      last = slot;
    },

    finish(): CompletedToolCall[] {
      return [...slots.values()]
        .sort((a, b) => a.order - b.order)
        .map((s) => {
          const out: CompletedToolCall = { id: s.id ?? newCallId(), name: s.name ?? "", args: {} };
          const raw = s.args.trim();
          if (raw === "") return out;
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.args = parsed;
            else out.parseError = "arguments are not a JSON object";
          } catch (e) {
            out.parseError = `invalid JSON arguments: ${(e as Error).message}`;
          }
          return out;
        });
    },
  };
}
