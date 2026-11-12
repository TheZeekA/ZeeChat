// What the model knows about a project chat's files: a listing plus the small text files in full.
// It rides in front of the latest user message through `retrieve` (like knowledge-base excerpts), never
// in the system prompt, so the cached prefix stays byte-stable while files change.

import { estimateTokens } from "./context";
import { projects } from "./ipc";
import type { Retrieval } from "./rag";
import type { RunnerDeps } from "./runner";
import type { WsFile } from "./types";
import { workspace } from "./workspace";

/** Upper bound for the file contents in the block, whatever the context window. */
export const PROJECT_BLOCK_MAX_CHARS = 30_000;

const TEXT_FORMATS = new Set([
  "txt", "md", "markdown", "csv", "json", "xml", "yaml", "yml", "html", "htm", "log", "svg",
  "py", "js", "ts", "tsx", "jsx", "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift",
  "sh", "ps1", "bat", "sql", "toml", "ini", "cfg", "env", "css", "scss", "vue", "svelte",
]);
/** Documents rendered from a stored Markdown/JSON source. */
const GENERATED_FORMATS = new Set(["docx", "pdf", "xlsx", "pptx"]);

const attr = (s: string) => s.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
/** Files in a project are shown relative to the project folder (the form read_file takes). */
const shownPath = (f: WsFile) => f.relPath.split("/").slice(1).join("/") || f.name;

/** Whether the file's content can be put in the block (generated docs only via a current source). */
const canInclude = (f: WsFile) => TEXT_FORMATS.has(f.format) || (GENERATED_FORMATS.has(f.format) && f.hasSource && !f.extModified);

export async function buildProjectBlock(
  project: { name: string },
  files: WsFile[],
  readText: (f: WsFile) => Promise<string>,
  budgetChars: number,
): Promise<string> {
  const list = files.map((f) => `${shownPath(f)} · ${f.format || "file"} · ${f.size} bytes · modified ${new Date(f.mtime).toISOString().slice(0, 10)}`);
  const parts: string[] = [`<project name="${attr(project.name)}">`, list.length ? list.join("\n") : "(no files yet)"];
  let used = 0;
  for (const f of [...files].filter(canInclude).sort((a, b) => a.size - b.size)) {
    let text: string;
    try {
      text = await readText(f);
    } catch {
      continue; // unreadable now: it stays in the list
    }
    if (used + text.length > budgetChars) continue; // a smaller later one is already behind us; larger ones can't fit either
    used += text.length;
    parts.push(`<file name="${attr(shownPath(f))}">\n${text.replace(/<\/file>/gi, "</ file>")}\n</file>`);
  }
  parts.push("Other files are listed only; use read_file to read them.", "</project>");
  return parts.join("\n");
}

/** The text the model would see for a file: its extracted text, or the source of a current generated doc. */
async function readFileText(f: WsFile): Promise<string> {
  const scope = { kind: "project", id: f.projectId ?? "" } as const;
  const { text, source } = await workspace.read(scope, shownPath(f));
  return GENERATED_FORMATS.has(f.format) ? (source ?? "") : text;
}

/**
 * Retrieval for a project chat. The scope is rescanned first (cheap) so edits made outside ZeeChat
 * are reflected (`extModified`) before deciding what may be read in full. A missing project folder
 * yields a short block saying so rather than an error.
 */
export function projectRetriever(projectId: string): RunnerDeps["retrieve"] {
  return async (_query, maxTokens): Promise<Retrieval> => {
    const done = (block: string): Retrieval => ({ block, sources: [], tokens: estimateTokens(block), notices: [] });
    let name = "project";
    try {
      name = (await projects.list()).find((p) => p.id === projectId)?.name ?? name;
      const files = await workspace.rescan({ kind: "project", id: projectId });
      return done(await buildProjectBlock({ name }, files, readFileText, Math.min(PROJECT_BLOCK_MAX_CHARS, maxTokens * 4)));
    } catch {
      return done(`<project name="${attr(name)}">\nThe project folder is missing or unreadable, so its files can't be listed.\n</project>`);
    }
  };
}

/** Runs both: the project block goes first, then the knowledge-base excerpts (given what's left of the budget). */
export function combineRetrievers(a?: RunnerDeps["retrieve"], b?: RunnerDeps["retrieve"]): RunnerDeps["retrieve"] {
  if (!a || !b) return a ?? b;
  return async (query, maxTokens, signal) => {
    const first = await a(query, maxTokens, signal);
    const second = await b(query, Math.max(256, maxTokens - (first?.tokens ?? 0)), signal);
    if (!first || !first.block) return second;
    if (!second || !second.block) return { ...first, sources: [...first.sources, ...(second?.sources ?? [])], notices: [...first.notices, ...(second?.notices ?? [])] };
    return {
      block: `${first.block}\n\n${second.block}`,
      sources: [...first.sources, ...second.sources],
      tokens: first.tokens + second.tokens,
      notices: [...first.notices, ...second.notices],
      ...(second.texts ? { texts: second.texts } : {}),
    };
  };
}
