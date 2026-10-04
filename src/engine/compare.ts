// Compare mode: one user message, one reply per model (siblings in the message tree). Pure helpers for
// picking the compared models and scheduling their runs.

import { isLocalProvider } from "./providers";
import type { TreeIndex } from "./tree";
import type { ConversationParams, Message, ProviderConfig } from "./types";

/** Extra models a chat compares against its own (so 2–3 replies in total). */
export const MAX_COMPARE_MODELS = 2;

export interface ModelRef {
  providerId: string;
  modelId: string;
}

const sameModel = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

/**
 * The compared models that can actually run: enabled providers that still list the model, without the
 * chat's own model or duplicates, at most MAX_COMPARE_MODELS.
 */
export function compareTargets(
  compare: ModelRef[] | undefined,
  primary: ModelRef,
  providers: ProviderConfig[],
): Array<{ cfg: ProviderConfig; modelId: string }> {
  const out: Array<{ cfg: ProviderConfig; modelId: string }> = [];
  for (const ref of compare ?? []) {
    if (out.length >= MAX_COMPARE_MODELS) break;
    if (sameModel(ref, primary) || out.some((t) => sameModel({ providerId: t.cfg.id, modelId: t.modelId }, ref))) continue;
    const cfg = providers.find((p) => p.id === ref.providerId && p.enabled);
    if (!cfg || !cfg.models.some((m) => m.id === ref.modelId)) continue;
    out.push({ cfg, modelId: ref.modelId });
  }
  return out;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

/**
 * The machine a local provider runs on (loopback names folded together; the port is ignored, since two
 * servers on one machine share its GPU). Undefined for hosted providers.
 */
export function localHost(cfg: Pick<ProviderConfig, "kind" | "flavor" | "baseUrl">): string | undefined {
  if (!isLocalProvider(cfg)) return undefined;
  let host: string;
  try {
    host = new URL(cfg.baseUrl.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "localhost";
  }
  return LOOPBACK.has(host) || host.endsWith(".localhost") || /^127\./.test(host) ? "localhost" : host;
}

/**
 * Splits runs into lanes that run in parallel; the runs within a lane run one after another. Local
 * providers on the same host share a lane (their models compete for the same VRAM); every other run
 * gets its own lane. Lane and in-lane order follow the input order (the chat's own model first).
 */
export function scheduleLanes<T>(runs: T[], cfgOf: (run: T) => Pick<ProviderConfig, "kind" | "flavor" | "baseUrl">): T[][] {
  const lanes: T[][] = [];
  const byHost = new Map<string, T[]>();
  for (const run of runs) {
    const host = localHost(cfgOf(run));
    if (host === undefined) {
      lanes.push([run]);
      continue;
    }
    const lane = byHost.get(host);
    if (lane) lane.push(run);
    else {
      const fresh = [run];
      byHost.set(host, fresh);
      lanes.push(fresh);
    }
  }
  return lanes;
}

/** Runs the lanes in parallel, each lane's runs in order. Queued runs are skipped once `signal` aborts. */
export async function runLanes<T>(lanes: T[][], run: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  await Promise.all(
    lanes.map(async (lane) => {
      for (const item of lane) {
        if (signal?.aborted) return;
        await run(item);
      }
    }),
  );
}

/**
 * Chat params for a compared model: the chat's sampling settings apply to every reply (a fair
 * comparison), but the context window and keep-alive are per model (pinned per model; a chat-level
 * num_ctx meant for the chat's own model would make Ollama reload the other one).
 */
export function comparedParams(params: ConversationParams | undefined): ConversationParams | undefined {
  if (!params) return params;
  const { numCtx: _n, keepAlive: _k, compare: _c, ...rest } = params;
  return rest;
}

export interface CompareGroupView {
  /** Index on the visible branch of the user message the replies answer. */
  anchorIndex: number;
  groupId: string;
  /** The group's replies, oldest first. */
  replies: Message[];
}

/**
 * The comparison to show side by side, if any: the latest user message on the visible branch, answered
 * by 2+ replies of one compare send (the one on the branch, else `pending`, the send in progress), none
 * of them kept yet. Older groups, and groups resolved with "Keep this one", show as normal branches.
 */
export function activeCompareGroup(
  tree: TreeIndex,
  path: Message[],
  pending?: { groupId: string; anchorId: string },
): CompareGroupView | undefined {
  let anchorIndex = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i].role === "user") {
      anchorIndex = i;
      break;
    }
  }
  if (anchorIndex === -1) return undefined;
  const anchor = path[anchorIndex];
  const live = pending?.anchorId === anchor.id ? pending.groupId : undefined;
  const groupId = path[anchorIndex + 1]?.meta?.compareGroup ?? live;
  if (!groupId) return undefined;
  const replies = (tree.children.get(anchor.id) ?? []).filter((m) => m.role === "assistant" && m.meta?.compareGroup === groupId);
  if (replies.some((m) => m.meta?.compareKept)) return undefined;
  if (replies.length < 2 && groupId !== live) return undefined;
  return { anchorIndex, groupId, replies };
}
