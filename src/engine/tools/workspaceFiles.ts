// The Workspace file tools: create_file, edit_file, read_file and list_files. The model never writes
// binary: it sends Markdown (pdf/docx), JSON sheets (xlsx), JSON slides (pptx) or SVG (png/svg),
// which src/engine/docs renders. Every path check happens in Rust (src-tauri/src/workspace.rs); a
// project chat is confined to its project's folder.

import { formatOf, render, type DeckSpec, type FileFormat, type RenderPayload, type SheetSpec, type SlideSpec } from "../docs";
import type { Scope, WsFile } from "../types";
import { localDateTime, workspace } from "../workspace";
import type { Tool, ToolContext } from "./types";

/** Where this chat's file tools work: its project's folder, else the Workspace root. */
export function scopeFor(ctx: ToolContext): Scope {
  const id = ctx.conversation?.projectId;
  return id ? { kind: "project", id } : { kind: "general" };
}

export type FileToolAction = "created" | "updated" | "saved_copy";

/** The JSON first line of a successful create_file / edit_file result (read by the chat's file card). */
export interface FileToolResult {
  ok: true;
  action: FileToolAction;
  fileId: string;
  name: string;
  /** Relative to the Workspace root (a project file starts with its project's folder). */
  relPath: string;
  /** The project's name, for a file in a project. */
  project: string | null;
}

const ACTIONS: ReadonlySet<string> = new Set<FileToolAction>(["created", "updated", "saved_copy"]);

export function parseFileToolResult(result?: string): FileToolResult | undefined {
  if (!result) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(result.split("\n", 1)[0]);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const ok =
    o.ok === true &&
    typeof o.action === "string" &&
    ACTIONS.has(o.action) &&
    typeof o.fileId === "string" &&
    typeof o.name === "string" &&
    typeof o.relPath === "string" &&
    (o.project === null || typeof o.project === "string");
  if (!ok) return undefined;
  return { ok: true, action: o.action as FileToolAction, fileId: o.fileId as string, name: o.name as string, relPath: o.relPath as string, project: o.project as string | null };
}

// ---- argument checks ----------------------------------------------------------------------------

/** A problem with the model's arguments: reported as "Error: <message>". */
class ArgError extends Error {}

const fail = (msg: string): never => {
  throw new ArgError(msg);
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function requireString(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.trim()) fail(`${what} is required`);
  return v as string;
}

/** Small models often send nested JSON as a string; accept that. */
function maybeJson(v: unknown, what: string): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return fail(`${what} is not valid JSON`);
  }
}

const SHEETS_EXAMPLE = '[{"name":"Sheet1","rows":[["Item","Price"],["Tea",4.5]]}]';
const DECK_EXAMPLE = '{"title":"Plan","slides":[{"layout":"title","title":"Plan","subtitle":"2026"},{"layout":"bullets","title":"Goals","bullets":["Grow","Hire"]}]}';
const LAYOUTS = ["title", "bullets", "two-column", "table", "image"] as const;

export function validateSheets(raw: unknown): SheetSpec[] {
  const v = maybeJson(raw, "sheets");
  if (!Array.isArray(v)) return fail(`sheets must be an array of {name, rows}, e.g. ${SHEETS_EXAMPLE}`);
  if (!v.length) fail("sheets needs at least one sheet");
  return v.map((s, i) => {
    const n = i + 1;
    if (!isObject(s)) return fail(`sheet ${n} must be an object {name, rows}`);
    if (typeof s.name !== "string" || !s.name.trim()) fail(`sheet ${n} needs a name`);
    const label = `sheet ${n} (${JSON.stringify(s.name)})`;
    if (!Array.isArray(s.rows)) fail(`${label} needs rows: an array of rows, each an array of cells`);
    const rows = (s.rows as unknown[]).map((row, r) => {
      if (!Array.isArray(row)) return fail(`${label}: row ${r + 1} must be an array of cells, e.g. ["Tea", 4.5]`);
      return row.map((cell, c) => {
        const okCell = cell === null || typeof cell === "string" || typeof cell === "boolean" || (typeof cell === "number" && Number.isFinite(cell));
        if (!okCell) fail(`${label}: row ${r + 1}, cell ${c + 1} must be text, a number, true/false or null`);
        return cell as string | number | boolean | null;
      });
    });
    return { name: s.name as string, rows };
  });
}

/** A list of text items; numbers and booleans are turned into text. */
function textList(v: unknown, label: string, field: string): string[] {
  if (!Array.isArray(v) || !v.length) return fail(`${label} needs ${field}`);
  return v.map((x) => {
    if (typeof x === "string") return x;
    if (typeof x === "number" || typeof x === "boolean") return String(x);
    return fail(`${label}: ${field} must be a list of text`);
  });
}

export function validateDeck(raw: unknown): DeckSpec {
  const v = maybeJson(raw, "deck");
  if (!isObject(v)) return fail(`deck must be an object {title, slides}, e.g. ${DECK_EXAMPLE}`);
  if (typeof v.title !== "string" || !v.title.trim()) fail("deck needs a title");
  if (!Array.isArray(v.slides) || !v.slides.length) fail("deck needs at least one slide");
  const slides = (v.slides as unknown[]).map((s, i): SlideSpec => {
    const n = i + 1;
    if (!isObject(s)) return fail(`slide ${n} must be an object with a layout and a title`);
    const layout = s.layout;
    if (typeof layout !== "string" || !(LAYOUTS as readonly string[]).includes(layout)) {
      return fail(
        layout === undefined
          ? `slide ${n} needs a layout: one of ${LAYOUTS.join(", ")}`
          : `slide ${n} has an unknown layout ${JSON.stringify(layout)}; use one of ${LAYOUTS.join(", ")}`,
      );
    }
    const label = `slide ${n} (${layout})`;
    if (typeof s.title !== "string" || !s.title.trim()) fail(`${label} needs a title`);
    const out: SlideSpec = { layout: layout as SlideSpec["layout"], title: s.title as string };
    if (typeof s.subtitle === "string") out.subtitle = s.subtitle;
    if (typeof s.notes === "string") out.notes = s.notes;
    switch (layout) {
      case "bullets":
        out.bullets = textList(s.bullets, label, "bullets");
        break;
      case "two-column":
        out.bullets = textList(s.bullets, label, "bullets");
        out.right = textList(s.right, label, "right");
        break;
      case "table":
        if (!Array.isArray(s.table) || !s.table.length) fail(`${label} needs table`);
        out.table = (s.table as unknown[]).map((row, r) => {
          if (!Array.isArray(row)) return fail(`${label}: table row ${r + 1} must be an array of cells`);
          if (!row.length) fail(`${label}: table row ${r + 1} is empty; give every row at least one cell`);
          return row.map((c) => (c === null || c === undefined ? "" : typeof c === "object" ? JSON.stringify(c) : String(c)));
        });
        break;
      case "image":
        if (typeof s.image !== "string" || !s.image.trim()) fail(`${label} needs image`);
        out.image = s.image as string;
        break;
    }
    return out;
  });
  return { title: v.title as string, slides };
}

type Payload = Pick<RenderPayload, "content" | "sheets" | "deck">;

/** What a format needs from the model, checked before anything is rendered. */
function payloadFor(format: FileFormat, ext: string, args: Record<string, unknown>): Payload {
  switch (format) {
    case "xlsx":
      if (args.sheets === undefined) fail(`xlsx files need sheets, e.g. ${SHEETS_EXAMPLE}`);
      return { sheets: validateSheets(args.sheets) };
    case "pptx":
      if (args.deck === undefined) fail(`pptx files need deck, e.g. ${DECK_EXAMPLE}`);
      return { deck: validateDeck(args.deck) };
    case "pdf":
    case "docx":
      if (typeof args.content !== "string") fail(`${ext} files need content: the document written as Markdown`);
      return { content: args.content as string };
    case "png":
    case "svg":
      if (typeof args.content !== "string") fail(`${ext} images need content: SVG markup (<svg ...>...</svg>)`);
      return { content: args.content as string };
    case "text":
      if (typeof args.content !== "string") fail("content is required: the file's text");
      return { content: args.content as string };
  }
}

/** The same payload rebuilt from edited source text (Markdown, SVG, or the stored JSON). */
function payloadFromSource(format: FileFormat, text: string): Payload {
  if (format === "xlsx") return { sheets: validateSheets(text) };
  if (format === "pptx") return { deck: validateDeck(text) };
  return { content: text };
}

// ---- names and paths ----------------------------------------------------------------------------

const EXT_RE = /\.([^./\\]+)$/;

function isKnownExt(ext: string): boolean {
  try {
    formatOf(`x.${ext}`);
    return true;
  } catch {
    return false;
  }
}

/** Gives `name` the format's extension: a known extension is replaced, an unknown one kept (`plan.v2` → `plan.v2.md`). */
function withExt(name: string, ext: string): string {
  const m = EXT_RE.exec(name);
  if (m && m[1].toLowerCase() === ext) return name;
  if (m && isKnownExt(m[1])) return name.slice(0, -m[0].length) + "." + ext;
  return `${name}.${ext}`;
}

const baseName = (path: string) => path.split(/[/\\]/).pop() ?? path;
const stemOf = (name: string) => baseName(name).replace(EXT_RE, "") || baseName(name);

/** A file's path as the chat sees it: project-relative in a project chat, Workspace-relative otherwise. */
function chatPath(file: WsFile, scope: Scope): string {
  return scope.kind === "project" ? file.relPath.split("/").slice(1).join("/") || file.name : file.relPath;
}

/** A project's name is its folder's name: the first segment of a project file's relPath. */
const projectOf = (file: WsFile) => (file.projectId ? file.relPath.split("/")[0] : null);

function fileResult(action: FileToolAction, file: WsFile, scope: Scope, original?: string): string {
  const project = projectOf(file);
  const json: FileToolResult = { ok: true, action, fileId: file.id, name: file.name, relPath: file.relPath, project };
  const p = chatPath(file, scope);
  const where = project ? `the project "${project}"` : "the Workspace";
  const sentence =
    action === "created"
      ? `Created "${p}" in ${where}. The user can open it from the file card in the chat.`
      : action === "updated"
        ? `Updated "${p}" in place.`
        : `"${original}" was edited outside ZeeChat or not made here, so it was left untouched and the changes were saved as a new file "${p}".`;
  return `${JSON.stringify(json)}\n${sentence}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", svg: "image/svg+xml", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** Loads a pptx image slide's picture through Rust, within the chat's own scope (so confinement applies). */
function imageLoader(scope: Scope): NonNullable<RenderPayload["loadImage"]> {
  return async (rel) => {
    const ext = EXT_RE.exec(rel)?.[1].toLowerCase() ?? "";
    const mime = IMAGE_MIME[ext];
    if (!mime) throw new Error(`image slides need a png or svg file, not "${rel}"`);
    return { data: `data:${mime};base64,${await workspace.readBytes(scope, rel)}` };
  };
}

async function renderFile(format: FileFormat, title: string, payload: Payload, scope: Scope) {
  const r = await render(format, { title, ...payload, loadImage: imageLoader(scope) });
  return { dataB64: bytesToBase64(r.bytes), source: r.source };
}

/** Runs a tool body; argument problems, render failures and Rust errors all become "Error: …". */
async function guarded(body: () => Promise<string>): Promise<string> {
  try {
    return await body();
  } catch (e) {
    const msg = e instanceof Error ? e.message : e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
    return `Error: ${msg}`;
  }
}

// ---- the tools ----------------------------------------------------------------------------------

const FORMATS = ["pdf", "docx", "xlsx", "pptx", "png", "svg", "md", "txt", "csv", "html", "json"];

const SHAPES =
  "What to send for each format:\n" +
  "- pdf, docx: content = the document written as Markdown (# headings, lists, **bold**, tables).\n" +
  `- xlsx: sheets = a list of sheets, each {name, rows}; rows is a list of rows, each a list of cells (text, number, true/false or null); the first row is the header. Example: ${SHEETS_EXAMPLE}\n` +
  `- pptx: deck = {title, slides}. Each slide has a layout and a title. Layouts: "title" (optional subtitle), "bullets" (bullets: list of text), "two-column" (bullets and right: lists of text), "table" (table: list of rows of text), "image" (image: path of a png or svg already in the Workspace). Any slide may have notes. Example: ${DECK_EXAMPLE}\n` +
  "- png, svg: images are drawn as SVG: content = SVG markup (<svg ...>...</svg>).\n" +
  "- md, txt, csv, html, json or code files: content = the file's text.";

export const createFileTool: Tool = {
  definition: {
    name: "create_file",
    description:
      "Create a new file and save it to the user's Workspace folder on their computer. Use this whenever the user asks for a document, report, letter, spreadsheet, presentation, slide deck, image, chart or any other file. " +
      "Pick the type with format (or the name's extension). Never overwrites: a name that is taken gets \" (2)\". To change an existing file use edit_file.\n" +
      SHAPES,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: 'File name, e.g. "Q3 report.pdf". The extension follows format.' },
        format: { type: "string", enum: FORMATS, description: "File type. Omit it to use the name's extension." },
        content: { type: "string", description: "Markdown for pdf/docx, SVG markup for png/svg, or the text of any other file." },
        sheets: {
          type: "array",
          description: "xlsx only: the sheets, each {name, rows}.",
          items: {
            type: "object",
            properties: { name: { type: "string" }, rows: { type: "array", items: { type: "array" } } },
            required: ["name", "rows"],
          },
        },
        deck: {
          type: "object",
          description: "pptx only: {title, slides}.",
          properties: { title: { type: "string" }, slides: { type: "array", items: { type: "object" } } },
          required: ["title", "slides"],
        },
      },
      required: ["name"],
    },
  },
  run: (args, ctx) =>
    guarded(async () => {
      const name = requireString(args.name, "name (the file name)").trim();
      const format = typeof args.format === "string" ? args.format : undefined;
      let resolved: { format: FileFormat; ext: string };
      try {
        resolved = formatOf(name, format);
      } catch (e) {
        return fail(`${(e as Error).message}; use one of ${FORMATS.join(", ")} or a code/text extension`);
      }
      const payload = payloadFor(resolved.format, resolved.ext, args);
      const path = withExt(name, resolved.ext);
      const scope = scopeFor(ctx);
      const { dataB64, source } = await renderFile(resolved.format, stemOf(path), payload, scope);
      const file = await workspace.write(scope, path, dataB64, "create", source, ctx.conversation?.id);
      return fileResult("created", file, scope);
    }),
};

/** Rust's text extraction (files::MAX_TEXT_CHARS) cuts files at this many characters and appends the marker. */
const EXTRACT_LIMIT = 200_000;
const EXTRACT_TRUNCATED = "\n[truncated]";
/** Rust's refusal to overwrite a hand-edited file (workspace::write_file). */
const CHANGED_OUTSIDE = "was changed outside ZeeChat";

export const editFileTool: Tool = {
  definition: {
    name: "edit_file",
    description:
      "Change a file in the Workspace. Either send the whole new version (content, sheets or deck, the same shapes as create_file), " +
      "or send find and replace to change every occurrence of an exact piece of text in a text file or in a generated document's Markdown/JSON/SVG source (call read_file first to see it). " +
      "Files made by ZeeChat and text files are updated in place; if the user edited a generated file in another app, or it is a document ZeeChat did not make, the changes are saved as a new file \"<name> (edited)\" and the original is kept. " +
      "A general chat can edit only files at the top level of the Workspace (not inside a project); a project chat can edit only its project's files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file's path as list_files shows it." },
        content: { type: "string", description: "The whole new text: Markdown for pdf/docx, SVG for png/svg, text otherwise." },
        sheets: { type: "array", description: "xlsx: the whole new sheets, each {name, rows}.", items: { type: "object" } },
        deck: { type: "object", description: "pptx: the whole new {title, slides}." },
        find: { type: "string", description: "Exact text to find (with replace)." },
        replace: { type: "string", description: 'Text to put in its place ("" deletes it).' },
      },
      required: ["path"],
    },
  },
  run: (args, ctx) =>
    guarded(async () => {
      const path = requireString(args.path, "path (the file's path as list_files shows it)").trim();
      const scope = scopeFor(ctx);
      const { file, text, source } = await workspace.read(scope, path);
      const { format, ext } = formatOf(file.name);

      let payload: Payload;
      if (args.find !== undefined) {
        if (typeof args.find !== "string" || !args.find) fail("find must be the exact text to change");
        if (typeof args.replace !== "string") fail('replace is required with find (use "" to delete the text)');
        let base: string;
        if (format === "text") {
          // Writing back a cut-off copy would lose the rest of the file.
          if (text.endsWith(EXTRACT_TRUNCATED) && text.length >= EXTRACT_LIMIT) {
            fail("this file is too large to edit with find/replace; send the whole new content instead");
          }
          base = text;
        } else if (source && !file.extModified) {
          base = source;
        } else {
          return fail(
            "find/replace works only on text files and on documents ZeeChat generated that were not edited since; send the whole new content instead (read_file shows the current text)",
          );
        }
        const find = args.find as string;
        if (!base.includes(find)) return "Error: text not found";
        payload = payloadFromSource(format, base.split(find).join(args.replace as string));
      } else {
        payload = payloadFor(format, ext, args);
      }

      // A user's own text file is edited in place; their documents (no source to rebuild from) get a copy.
      const copy = file.extModified || (file.origin === "user" && !file.hasSource && format !== "text");
      const stem = stemOf(file.name);
      const { dataB64, source: newSource } = await renderFile(format, stem, payload, scope);
      const saveCopy = async () => {
        const dir = path.replace(/\\/g, "/").split("/").slice(0, -1);
        const copyPath = [...dir, `${stem} (edited).${ext}`].join("/");
        const saved = await workspace.write(scope, copyPath, dataB64, "create", newSource, ctx.conversation?.id);
        return fileResult("saved_copy", saved, scope, chatPath(file, scope));
      };
      if (copy) return saveCopy();
      try {
        const updated = await workspace.write(scope, path, dataB64, "overwrite", newSource, ctx.conversation?.id);
        return fileResult("updated", updated, scope);
      } catch (e) {
        // Rust refuses to overwrite a file edited by hand since it was read: keep the user's version.
        if (e instanceof Error && e.message.includes(CHANGED_OUTSIDE)) return saveCopy();
        throw e;
      }
    }),
};

export const READ_LIMIT = 60_000;

/** Appended to read_file / list_files: never go looking through the user's files to guess what they meant. */
export const ASK_DONT_SEARCH =
  "Only use this when the user asks about their files or refers to a file. Never search the user's files to work out what an unclear request means: ask the user instead.";

export const readFileTool: Tool = {
  definition: {
    name: "read_file",
    description:
      "Read a file from the Workspace. For documents ZeeChat generated it returns their Markdown (pdf/docx), JSON (xlsx sheets, pptx deck) or SVG source; for other files, their text. " +
      ASK_DONT_SEARCH,
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "The file's path as list_files shows it." } },
      required: ["path"],
    },
  },
  run: (args, ctx) =>
    guarded(async () => {
      const path = requireString(args.path, "path (the file's path as list_files shows it)").trim();
      const { file, text, source } = await workspace.read(scopeFor(ctx), path);
      const body = source && !file.extModified ? source : text;
      if (body.length <= READ_LIMIT) return body;
      const n = (x: number) => x.toLocaleString("en-US");
      return `${body.slice(0, READ_LIMIT)}\n\n[Truncated: showing the first ${n(READ_LIMIT)} of ${n(body.length)} characters.]`;
    }),
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Most files a general chat's list_files shows; the rest are counted in one line. */
export const MAX_LIST_FILES = 200;

export const listFilesTool: Tool = {
  definition: {
    name: "list_files",
    description:
      "List the files in the Workspace, one per line as path · format · size · last modified. Use the path with read_file and edit_file. " +
        "In a project chat it lists the project's files; outside a project only the files at the top level of the Workspace (each folder is a project, and its files are listed only in that project's own chats). " +
      ASK_DONT_SEARCH,
    parameters: { type: "object", properties: {} },
  },
  run: (_args, ctx) =>
    guarded(async () => {
      const scope = scopeFor(ctx);
      // A general chat sees only top-level files: project files stay inside their project's chats.
      const files = await workspace.list(scope);
      if (!files.length) return scope.kind === "project" ? "This project has no files yet." : "The Workspace has no files yet.";
      const shown = scope.kind === "project" ? files : files.slice(0, MAX_LIST_FILES);
      const lines = shown.map((f) => `${chatPath(f, scope)} · ${f.format || "file"} · ${formatSize(f.size)} · ${localDateTime(f.mtime)}`);
      if (files.length > shown.length) lines.push(`…and ${files.length - shown.length} more files`);
      return lines.join("\n");
    }),
};

export const WORKSPACE_TOOLS: Tool[] = [createFileTool, editFileTool, readFileTool, listFilesTool].map((t) => Object.assign(t, { workspaceFiles: true as const }));
