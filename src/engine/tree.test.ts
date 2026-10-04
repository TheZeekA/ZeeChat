import type { Message, Role } from "./types";
import {
  activePath,
  branchInfo,
  buildTree,
  defaultLeaf,
  latestLeaf,
  leafAfterDelete,
  pathTo,
  regenerateAnchor,
  resolveLeaf,
  siblingsOf,
  subtreeIds,
} from "./tree";

const m = (id: string, parentId: string | undefined | null, createdAt: number, role: Role = "user"): Message => ({
  id,
  conversationId: "c",
  role,
  parts: [{ type: "text", text: id }],
  createdAt,
  parentId: parentId as string | undefined,
});

// u1 ─ a1 ─ u2 ─ a2
//    ├ a1b ─ u3            (regenerated reply, then a follow-up)
//    └ a1c                 (another regeneration, created last at that level)
// u1b (edited first message: a second root)
const nodes = [
  m("u1", undefined, 1),
  m("a1", "u1", 2, "assistant"),
  m("u2", "a1", 3),
  m("a2", "u2", 4, "assistant"),
  m("a1b", "u1", 5, "assistant"),
  m("u3", "a1b", 6),
  m("a1c", "u1", 7, "assistant"),
  m("u1b", null, 8),
];
const ids = (ms: Message[]) => ms.map((x) => x.id);

test("buildTree indexes children by parent, ordered by createdAt then input order", () => {
  const t = buildTree(nodes);
  expect(ids(t.children.get(null)!)).toEqual(["u1", "u1b"]);
  expect(ids(t.children.get("u1")!)).toEqual(["a1", "a1b", "a1c"]);
  const tie = buildTree([m("r", undefined, 1), m("x", "r", 5), m("y", "r", 5)]);
  expect(ids(tie.children.get("r")!)).toEqual(["x", "y"]);
});

test("unknown parents and self-parents become roots", () => {
  const t = buildTree([m("x", "gone", 1), m("y", "y", 2)]);
  expect(ids(t.children.get(null)!)).toEqual(["x", "y"]);
});

test("pathTo walks from the leaf up to the root", () => {
  const t = buildTree(nodes);
  expect(ids(pathTo(t, "a2"))).toEqual(["u1", "a1", "u2", "a2"]);
  expect(ids(pathTo(t, "u3"))).toEqual(["u1", "a1b", "u3"]);
  expect(pathTo(t, "nope")).toEqual([]);
  expect(pathTo(t, undefined)).toEqual([]);
});

test("pathTo survives a parent cycle", () => {
  const t = buildTree([m("a", "b", 1), m("b", "a", 2)]);
  expect(pathTo(t, "a").length).toBeLessThanOrEqual(2);
});

test("siblingsOf returns the message with its siblings in order", () => {
  const t = buildTree(nodes);
  expect(ids(siblingsOf(t, "a1b"))).toEqual(["a1", "a1b", "a1c"]);
  expect(ids(siblingsOf(t, "u2"))).toEqual(["u2"]);
  expect(ids(siblingsOf(t, "u1"))).toEqual(["u1", "u1b"]);
  expect(siblingsOf(t, "nope")).toEqual([]);
});

test("subtreeIds lists the node and all its descendants", () => {
  const t = buildTree(nodes);
  expect(subtreeIds(t, "a1").sort()).toEqual(["a1", "a2", "u2"]);
  expect(subtreeIds(t, "u1").length).toBe(7);
  expect(subtreeIds(t, "nope")).toEqual([]);
});

test("latestLeaf picks the most recent activity under a node", () => {
  const t = buildTree(nodes);
  expect(latestLeaf(t, "a1")).toBe("a2");
  expect(latestLeaf(t, "a1b")).toBe("u3");
  expect(latestLeaf(t, "u1")).toBe("a1c");
  expect(latestLeaf(t, "a2")).toBe("a2");
  // an old branch continued later wins over a newer but abandoned one
  const t2 = buildTree([m("r", undefined, 1), m("x", "r", 2), m("y", "r", 3), m("x2", "x", 10)]);
  expect(latestLeaf(t2, "r")).toBe("x2");
});

test("defaultLeaf / resolveLeaf / activePath fall back to the latest activity", () => {
  const t = buildTree(nodes);
  expect(defaultLeaf(t)).toBe("u1b");
  expect(resolveLeaf(t, "a2")).toBe("a2");
  expect(resolveLeaf(t, "deleted")).toBe("u1b");
  expect(ids(activePath(nodes, "u3"))).toEqual(["u1", "a1b", "u3"]);
  expect(ids(activePath(nodes, undefined))).toEqual(["u1b"]);
  expect(activePath([], undefined)).toEqual([]);
  expect(defaultLeaf(buildTree([]))).toBeUndefined();
});

test("a linear (migrated) chat is a single path", () => {
  const chain = [m("1", undefined, 1), m("2", "1", 2, "assistant"), m("3", "2", 3, "tool"), m("4", "3", 4)];
  expect(ids(activePath(chain, undefined))).toEqual(["1", "2", "3", "4"]);
  expect(branchInfo(buildTree(chain), chain)).toEqual({});
});

test("branchInfo reports position and count for messages with siblings", () => {
  const t = buildTree(nodes);
  const info = branchInfo(t, pathTo(t, "u3"));
  expect(info).toEqual({
    u1: { index: 0, count: 2, ids: ["u1", "u1b"] },
    a1b: { index: 1, count: 3, ids: ["a1", "a1b", "a1c"] },
  });
});

test("regenerateAnchor skips assistant and tool messages up to the prompting user message", () => {
  const chain = [m("u", undefined, 1), m("a", "u", 2, "assistant"), m("t", "a", 3, "tool"), m("a2", "t", 4, "assistant")];
  const t = buildTree(chain);
  expect(regenerateAnchor(t, "a2")?.id).toBe("u");
  expect(regenerateAnchor(t, "a")?.id).toBe("u");
  expect(regenerateAnchor(t, "u")).toBeUndefined();
  expect(regenerateAnchor(buildTree([m("a", undefined, 1, "assistant")]), "a")).toBeUndefined();
});

test("leafAfterDelete moves to a neighbouring branch, else to the parent", () => {
  const t = buildTree(nodes);
  expect(leafAfterDelete(t, "a1b")).toBe("a2"); // previous sibling's latest leaf
  expect(leafAfterDelete(t, "a1")).toBe("u3"); // no previous → next sibling
  expect(leafAfterDelete(t, "u2")).toBe("a1"); // only child → parent
  expect(leafAfterDelete(buildTree([m("r", undefined, 1)]), "r")).toBeUndefined();
  expect(leafAfterDelete(t, "nope")).toBeUndefined();
});
