import { pendingStatus, SLOW_START_MS } from "./PendingStatus";
import type { ChatLive } from "../../stores/chat";

const live = (p: Partial<ChatLive> = {}): ChatLive => ({ startedAt: 0, local: true, maybeLoading: false, reasoningControl: false, ...p });

test("prompt progress shows processed / total with a fraction", () => {
  expect(pendingStatus(live({ progress: { processed: 3200, total: 12000 } }), true, 0)).toEqual({
    label: "Reading prompt 3,200 / 12,000 tokens",
    fraction: 3200 / 12000,
  });
  expect(pendingStatus(live({ progress: { processed: 500, total: 1000, cached: 400 } }), false, 0)?.label).toBe("Reading prompt 500 / 1,000 tokens (400 cached)");
});

test("local servers show an elapsed state after a slow start", () => {
  expect(pendingStatus(live(), true, SLOW_START_MS - 1)).toBeUndefined();
  expect(pendingStatus(live(), true, 4200)?.label).toBe("Processing prompt… 4s");
  expect(pendingStatus(live({ maybeLoading: true }), true, 4200)?.label).toBe("Loading model… 4s");
});

test("nothing for hosted providers, once content arrived, or without a stream", () => {
  expect(pendingStatus(live({ local: false }), true, 9000)).toBeUndefined();
  expect(pendingStatus(live(), false, 9000)).toBeUndefined();
  expect(pendingStatus(undefined, true, 9000)).toBeUndefined();
});
