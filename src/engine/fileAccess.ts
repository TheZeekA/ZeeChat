// "May the model look at your files?": which Workspace tool calls need the user's OK in a chat outside a
// project. Creating files never does; reading or editing a file that already existed does, unless this
// chat made it. The runner asks at most once per reply (see runTurn's requestFileAccess).

import { toolResultsOf } from "./providers/common";
import { parseFileToolResult } from "./tools/workspaceFiles";
import type { Conversation, Message, Settings } from "./types";

export type FileAccessDecision = "once" | "chat" | "deny";

export interface FileAccessRequest {
  /** The first gated call of the reply (the card is shown for the whole reply). */
  callId: string;
  /** Every gated tool in the batch that asked, in order (list_files = "list your files"). */
  tools: string[];
  /** Every existing file those calls name (the answer also covers later calls in the reply). */
  paths: string[];
}

export const FILE_ACCESS_DENIED =
  "Error: The user declined access to their existing files. Don't try again in this reply; if you need something from their files, ask them.";

/** Whether this chat asks at all: outside a project, setting on, not granted for the chat. */
export function fileAccessGateOn(conv: Pick<Conversation, "projectId" | "params">, settings: Settings): boolean {
  if (conv.projectId) return false;
  if (conv.params?.fileAccess === "allow") return false;
  return settings.tools.workspace.askBeforeReading !== false;
}

/** Workspace paths this chat created or edited (from its create_file / edit_file results). */
export function ownFilePaths(messages: Message[]): Set<string> {
  const out = new Set<string>();
  const add = (content: string | undefined) => {
    const r = parseFileToolResult(content);
    if (r) out.add(r.relPath);
  };
  for (const m of messages) {
    for (const r of toolResultsOf(m)) if (r.name === "create_file" || r.name === "edit_file") add(r.content);
    for (const p of m.parts) if (p.type === "tool_call" && (p.name === "create_file" || p.name === "edit_file")) add(p.result);
  }
  return out;
}

/** Image slides' paths in a pptx deck (an object, or the JSON string small models send). */
function deckImages(deck: unknown): string[] {
  let d = deck;
  if (typeof d === "string") {
    try {
      d = JSON.parse(d);
    } catch {
      return []; // the tool rejects it before reading anything
    }
  }
  const slides = d && typeof d === "object" ? (d as { slides?: unknown }).slides : undefined;
  if (!Array.isArray(slides)) return [];
  return slides.flatMap((s) => (s && typeof s === "object" && typeof (s as { image?: unknown }).image === "string" ? [((s as { image: string }).image).trim()] : []));
}

/** Images a find/replace edit adds to a deck's JSON source ("image":"x.png"), which re-rendering loads. */
function replacedImages(args: Record<string, unknown>): string[] {
  if (args.find === undefined || typeof args.replace !== "string") return [];
  return [...args.replace.matchAll(/"image"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => {
    try {
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return m[1];
    }
  });
}

/**
 * The existing files a call would look at: undefined = not gated, [] = gated without paths (list_files,
 * or a call whose path is missing). Files in `own` (made by this chat) don't count.
 */
export function fileAccessNeed(name: string, args: Record<string, unknown>, own: Set<string>): string[] | undefined {
  const foreign = (paths: string[]) => paths.filter((p) => p && !own.has(p));
  switch (name) {
    case "list_files":
      return [];
    case "read_file":
    case "edit_file": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      const paths = foreign([...(path ? [path] : []), ...(name === "edit_file" ? [...deckImages(args.deck), ...replacedImages(args)] : [])]);
      if (paths.length) return paths;
      return path ? undefined : [];
    }
    case "create_file": {
      const paths = foreign(deckImages(args.deck));
      return paths.length ? paths : undefined;
    }
    default:
      return undefined;
  }
}
