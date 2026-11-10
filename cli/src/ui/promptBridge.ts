// Connects the Gate's `prompt` callback to the screen: `ask` is passed to the Gate, the App
// subscribes and shows the open request. A request whose signal aborts (the turn was stopped) is
// closed at once; the Gate then treats it as denied.

import type { PromptAnswer, PromptRequest } from "../permissions/types";

export interface OpenPrompt {
  /** Unique per request (a repeated identical request is a new prompt). */
  id: number;
  request: PromptRequest;
  answer(a: PromptAnswer): void;
}

export class PromptBridge {
  private queue: OpenPrompt[] = [];
  private nextId = 1;
  private listeners = new Set<(p: OpenPrompt | undefined) => void>();

  /** The Gate's prompt callback. */
  ask = (request: PromptRequest, signal?: AbortSignal): Promise<PromptAnswer> => {
    if (signal?.aborted) return Promise.resolve({ option: "deny" });
    return new Promise<PromptAnswer>((resolve) => {
      const entry: OpenPrompt = {
        id: this.nextId++,
        request,
        answer: (a) => {
          if (!this.remove(entry)) return;
          signal?.removeEventListener("abort", onAbort);
          resolve(a);
        },
      };
      const onAbort = () => entry.answer({ option: "deny" });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
      if (this.queue.length === 1) this.notify();
    });
  };

  get current(): OpenPrompt | undefined {
    return this.queue[0];
  }

  subscribe(fn: (p: OpenPrompt | undefined) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Denies every open request (on exit). */
  cancelAll(): void {
    for (const p of [...this.queue]) p.answer({ option: "deny" });
  }

  private remove(entry: OpenPrompt): boolean {
    const i = this.queue.indexOf(entry);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    if (i === 0) this.notify();
    return true;
  }

  private notify(): void {
    const cur = this.queue[0];
    for (const fn of [...this.listeners]) fn(cur);
  }
}
