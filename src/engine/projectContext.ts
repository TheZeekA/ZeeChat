// What the model knows about a project chat's files: a listing plus the small text files in full.
// It rides in front of the latest user message through `retrieve` (like knowledge-base excerpts), never
// in the system prompt, so the cached prefix stays byte-stable while files change.

import { estimateTokens, CHARS_PER_TOKEN } from "./context";
import { projects } from "./ipc";
import type { Retrieval } from "./rag";
import type { RunnerDeps } from "./runner";
import type { WsFile } from "./types";
import { localDateTime, workspace } from "./workspace";

/** Upper bound for the whole block in characters, whatever the context window. */
export const PROJECT_BLOCK_MAX_CHARS = 30_000;
/** Share of the retrieval budget the project block may use when knowledge-base excerpts also ride along. */
export const PROJECT_SHARE_WITH_KB = 0.7;
/** Most files listed; the rest are summarised in one line. */
export const MAX_LISTED_FILES = 200;
const MIN_KB_TOKENS = 256;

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

/**
 * `budgetChars` bounds the WHOLE block (list, wrappers, contents, hint), so its token estimate stays
 * within the cap the caller derived from it. File contents only fill what the list leaves over.
 */
export async function buildProjectBlock(
  project: { name: string },
  files: WsFile[],
  readText: (f: WsFile) => Promise<string>,
  budgetChars: number,
): Promise<string> {
  const lines = files.slice(0, MAX_LISTED_FILES).map((f) => `${shownPath(f)} · ${f.format || "file"} · ${f.size} bytes · modified ${localDateTime(f.mtime).slice(0, 10)}`);
  const head = `<project name="${attr(project.name)}">`;
  const tail = ["Other files are listed only; use read_file to read them.", "</project>"].join("\n");
  const listing = () => {
    const hidden = files.length - lines.length;
    const body = lines.length || hidden ? [...lines, ...(hidden > 0 ? [`…and ${hidden} more files; use list_files to see all`] : [])] : ["(no files yet)"];
    return [head, ...body].join("\n");
  };
  while (lines.length && listing().length + 1 + tail.length > budgetChars) lines.pop();
  const listed = new Set(files.slice(0, lines.length));
  const top = listing();
  const parts: string[] = [top];
  let remaining = budgetChars - top.length - 1 - tail.length;
  for (const f of files.filter((x) => listed.has(x) && canInclude(x)).sort((a, b) => a.size - b.size)) {
    if (f.size + 20 > remaining) break; // sorted by size: nothing later fits either
    let text: string;
    try {
      text = await readText(f);
    } catch {
      continue; // unreadable now: it stays in the list
    }
    if (!text) continue;
    const wrapped = `<file name="${attr(shownPath(f))}">\n${text.replace(/<\/file>/gi, "</ file>")}\n</file>`;
    if (wrapped.length + 1 > remaining) continue;
    remaining -= wrapped.length + 1;
    parts.push(wrapped);
  }
  parts.push(tail);
  return parts.join("\n");
}

/** The text the model would see for a file: its extracted text, or the source of a current generated doc. */
async function readFileText(f: WsFile): Promise<string> {
  const scope = { kind: "project", id: f.projectId ?? "" } as const;
  const { text, source } = await workspace.read(scope, shownPath(f));
  if (!GENERATED_FORMATS.has(f.format)) return text;
  if (!source) throw new Error("no source"); // listed only: never show a rendered doc without its source
  return source;
}

/**
 * Retrieval for a project chat. The scope is rescanned first (cheap) so edits made outside ZeeChat
 * are reflected (`extModified`) before deciding what may be read in full. A missing project folder
 * yields a short block saying so rather than an error. The block fits its own cap: all of `maxTokens`
 * alone, or 70% of it when `withKb` (knowledge-base excerpts get the rest).
 */
export function projectRetriever(projectId: string, opts: { withKb?: boolean } = {}): RunnerDeps["retrieve"] {
  return async (_query, maxTokens): Promise<Retrieval> => {
    const capTokens = opts.withKb ? Math.floor(maxTokens * PROJECT_SHARE_WITH_KB) : maxTokens;
    const budgetChars = Math.min(PROJECT_BLOCK_MAX_CHARS, Math.floor(capTokens * CHARS_PER_TOKEN));
    const done = (block: string): Retrieval => ({ block, sources: [], tokens: estimateTokens(block), notices: [] });
    let name = "project";
    try {
      name = (await projects.list()).find((p) => p.id === projectId)?.name ?? name;
      const files = await workspace.rescan({ kind: "project", id: projectId });
      return done(await buildProjectBlock({ name }, files, readFileText, budgetChars));
    } catch {
      return done(`<project name="${attr(name)}">\nThe project folder is missing or unreadable, so its files can't be listed.\n</project>`);
    }
  };
}

/** Runs both: the project block first, then knowledge-base excerpts with what's left (skipped under 256 tokens). One failing doesn't drop the other. */
export function combineRetrievers(a?: RunnerDeps["retrieve"], b?: RunnerDeps["retrieve"]): RunnerDeps["retrieve"] {
  if (!a || !b) return a ?? b;
  return async (query, maxTokens, signal) => {
    const first = await a(query, maxTokens, signal).catch(() => undefined);
    const room = maxTokens - (first?.block ? first.tokens : 0);
    const second = room < MIN_KB_TOKENS ? undefined : await b(query, room, signal).catch(() => undefined);
    if (!first?.block) return second;
    if (!second?.block) return { ...first, notices: [...first.notices, ...(second?.notices ?? [])], sources: [...first.sources, ...(second?.sources ?? [])] };
    return {
      block: `${first.block}\n\n${second.block}`,
      sources: [...first.sources, ...second.sources],
      tokens: first.tokens + second.tokens,
      notices: [...first.notices, ...second.notices],
      ...(second.texts ? { texts: second.texts } : {}),
    };
  };
}
