// Conversation tree helpers. Messages form a tree through `parentId` (regenerate/edit add siblings);
// the visible conversation is the path from the root down to the active leaf. Pure functions only.

import type { Message } from "./types";

export interface TreeIndex {
  byId: Map<string, Message>;
  /** Children per parent id (`null` = roots), ordered by createdAt then input order. */
  children: Map<string | null, Message[]>;
  /** Input position, the tie-breaker for equal createdAt (the DB lists by created_at, rowid). */
  order: Map<string, number>;
}

/** Parent key of a message; an unknown parent (deleted, or never stored) makes it a root. */
function parentKey(m: Message, byId: Map<string, Message>): string | null {
  const p = m.parentId ?? null;
  return p !== null && byId.has(p) && p !== m.id ? p : null;
}

export function buildTree(nodes: Message[]): TreeIndex {
  const byId = new Map<string, Message>();
  const order = new Map<string, number>();
  nodes.forEach((m, i) => {
    byId.set(m.id, m);
    order.set(m.id, i);
  });
  const children = new Map<string | null, Message[]>();
  for (const m of nodes) {
    const key = parentKey(m, byId);
    const list = children.get(key);
    if (list) list.push(m);
    else children.set(key, [m]);
  }
  const cmp = (a: Message, b: Message) => a.createdAt - b.createdAt || order.get(a.id)! - order.get(b.id)!;
  for (const list of children.values()) list.sort(cmp);
  return { byId, children, order };
}

/** Root → leaf path ending at `leafId` (empty when unknown). Cycles are cut. */
export function pathTo(tree: TreeIndex, leafId: string | undefined): Message[] {
  const out: Message[] = [];
  const seen = new Set<string>();
  let cur = leafId ? tree.byId.get(leafId) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    const p = parentKey(cur, tree.byId);
    cur = p === null ? undefined : tree.byId.get(p);
  }
  return out.reverse();
}

/** The message and its siblings (same parent), ordered by createdAt. */
export function siblingsOf(tree: TreeIndex, id: string): Message[] {
  const m = tree.byId.get(id);
  if (!m) return [];
  return tree.children.get(parentKey(m, tree.byId)) ?? [m];
}

/** `id` and every descendant (pre-order). */
export function subtreeIds(tree: TreeIndex, id: string): string[] {
  if (!tree.byId.has(id)) return [];
  const out: string[] = [];
  const stack = [id];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    const kids = tree.children.get(cur) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i].id);
  }
  return out;
}

/**
 * The leaf of the most recent activity under `id` (the latest-created message in its subtree; ties go to
 * the later/deeper one). Switching to a branch lands where the user last was in it.
 */
export function latestLeaf(tree: TreeIndex, id: string): string | undefined {
  let best: Message | undefined;
  for (const sid of subtreeIds(tree, id)) {
    const m = tree.byId.get(sid)!;
    if (!best || m.createdAt > best.createdAt || (m.createdAt === best.createdAt && tree.order.get(m.id)! > tree.order.get(best.id)!)) best = m;
  }
  return best?.id;
}

/** Leaf to show when none is stored (or it no longer exists): the latest activity in the whole tree. */
export function defaultLeaf(tree: TreeIndex): string | undefined {
  let best: string | undefined;
  let bestAt = -Infinity;
  for (const root of tree.children.get(null) ?? []) {
    const leaf = latestLeaf(tree, root.id);
    const at = leaf ? tree.byId.get(leaf)!.createdAt : -Infinity;
    if (leaf && at >= bestAt) {
      best = leaf;
      bestAt = at;
    }
  }
  return best;
}

/** The stored leaf when it exists, else the default one. */
export function resolveLeaf(tree: TreeIndex, leafId: string | undefined): string | undefined {
  return leafId && tree.byId.has(leafId) ? leafId : defaultLeaf(tree);
}

/** Visible conversation: the path to the active leaf (falls back to the latest activity). */
export function activePath(nodes: Message[], leafId: string | undefined): Message[] {
  const tree = buildTree(nodes);
  return pathTo(tree, resolveLeaf(tree, leafId));
}

export interface BranchInfo {
  /** 0-based position among the siblings. */
  index: number;
  count: number;
  /** Sibling ids in order. */
  ids: string[];
}

/** Sibling navigation info for every message on `path` that has siblings. */
export function branchInfo(tree: TreeIndex, path: Message[]): Record<string, BranchInfo> {
  const out: Record<string, BranchInfo> = {};
  for (const m of path) {
    const sibs = siblingsOf(tree, m.id);
    if (sibs.length > 1) out[m.id] = { index: sibs.findIndex((s) => s.id === m.id), count: sibs.length, ids: sibs.map((s) => s.id) };
  }
  return out;
}

/**
 * Where to re-run from when regenerating `messageId`: the nearest ancestor that is not an assistant or
 * tool message (normally the user message that prompted it). Undefined when there is none.
 */
export function regenerateAnchor(tree: TreeIndex, messageId: string): Message | undefined {
  const path = pathTo(tree, messageId);
  for (let i = path.length - 2; i >= 0; i--) {
    if (path[i].role !== "assistant" && path[i].role !== "tool") return path[i];
  }
  return undefined;
}

/**
 * The leaf to show after deleting the branch at `id`: the latest leaf under the previous sibling (else the
 * next one), else the parent. Undefined when nothing is left on that side of the tree.
 */
export function leafAfterDelete(tree: TreeIndex, id: string): string | undefined {
  const m = tree.byId.get(id);
  if (!m) return undefined;
  const sibs = siblingsOf(tree, id);
  const i = sibs.findIndex((s) => s.id === id);
  const neighbour = sibs[i - 1] ?? sibs[i + 1];
  if (neighbour) return latestLeaf(tree, neighbour.id);
  const p = parentKey(m, tree.byId);
  return p ?? undefined;
}
