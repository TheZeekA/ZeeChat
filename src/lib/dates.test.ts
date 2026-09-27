import { groupConversations, relativeLabel } from "./dates";
import type { Conversation } from "../engine/types";

const NOW = new Date(2026, 8, 27, 15, 0, 0).getTime(); // Sunday 27 Sep 2026, 15:00 local
const DAY = 24 * 60 * 60 * 1000;

const conv = (id: string, updatedAt: number, pinned = false): Conversation => ({
  id,
  title: id,
  createdAt: updatedAt,
  updatedAt,
  providerId: "p",
  modelId: "m",
  pinned,
  archived: false,
});

test("groups by pinned, today, yesterday, previous 7/30 days, then month", () => {
  const items = [
    conv("today", NOW - 60_000),
    conv("pinned-old", NOW - 90 * DAY, true),
    conv("yesterday", NOW - 1 * DAY),
    conv("week", NOW - 5 * DAY),
    conv("month", NOW - 20 * DAY),
    conv("july", new Date(2026, 6, 4).getTime()),
    conv("lastyear", new Date(2025, 11, 25).getTime()),
  ];
  const groups = groupConversations(items, NOW);
  expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
    ["Pinned", ["pinned-old"]],
    ["Today", ["today"]],
    ["Yesterday", ["yesterday"]],
    ["Previous 7 Days", ["week"]],
    ["Previous 30 Days", ["month"]],
    ["July", ["july"]],
    ["December 2025", ["lastyear"]],
  ]);
});

test("empty groups are omitted and order within a group is preserved", () => {
  const groups = groupConversations([conv("b", NOW - 1000), conv("a", NOW - 2000)], NOW);
  expect(groups).toEqual([{ label: "Today", items: [expect.objectContaining({ id: "b" }), expect.objectContaining({ id: "a" })] }]);
});

test("relativeLabel", () => {
  expect(relativeLabel(NOW - 30_000, NOW)).toBe("just now");
  expect(relativeLabel(NOW - 5 * 60_000, NOW)).toBe("5m ago");
  expect(relativeLabel(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
  expect(relativeLabel(NOW - 2 * DAY, NOW)).toBe("2d ago");
});
