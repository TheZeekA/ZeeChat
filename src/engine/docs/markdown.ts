// Markdown -> a small block AST shared by the PDF and Word renderers.
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Root, RootContent, PhrasingContent, ListItem, TableRow } from "mdast";

export type Inline = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  link?: string;
};

export type DocBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; inlines: Inline[] }
  | { kind: "para"; inlines: Inline[] }
  | { kind: "list"; ordered: boolean; items: Inline[][] }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] }
  | { kind: "code"; text: string }
  | { kind: "quote"; inlines: Inline[] }
  | { kind: "rule" };

type Style = Omit<Inline, "text">;

/** Two spaces of leading text per nesting level of a flattened list item. */
const INDENT = "  ";

/** Splits the leading indentation marker off a flattened list item. */
export function splitIndent(item: Inline[]): { depth: number; inlines: Inline[] } {
  const first = item[0];
  if (first && !first.bold && !first.italic && !first.code && !first.link && /^ +$/.test(first.text)) {
    return { depth: first.text.length / INDENT.length, inlines: item.slice(1) };
  }
  return { depth: 0, inlines: item };
}

/** The only link schemes a generated document may carry. */
const SAFE_LINK = /^(https?|mailto):/i;

function inlinesOf(nodes: PhrasingContent[], style: Style = {}): Inline[] {
  const out: Inline[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        out.push({ text: n.value, ...style });
        break;
      case "strong":
        out.push(...inlinesOf(n.children, { ...style, bold: true }));
        break;
      case "emphasis":
        out.push(...inlinesOf(n.children, { ...style, italic: true }));
        break;
      case "delete":
        out.push(...inlinesOf(n.children, style));
        break;
      case "inlineCode":
        out.push({ text: n.value, ...style, code: true });
        break;
      case "link":
        // A document's links must not launch anything: other schemes keep their text, unlinked.
        out.push(...inlinesOf(n.children, SAFE_LINK.test(n.url) ? { ...style, link: n.url } : style));
        break;
      case "break":
        out.push({ text: "\n", ...style });
        break;
      case "image":
        if (n.alt) out.push({ text: n.alt, ...style });
        break;
      case "html":
        out.push({ text: n.value, ...style });
        break;
      default:
        // footnote references etc.: keep any readable text
        if ("children" in n) out.push(...inlinesOf(n.children as PhrasingContent[], style));
        else if ("value" in n && typeof n.value === "string") out.push({ text: n.value, ...style });
    }
  }
  return out;
}

/** Inlines of a container's block children, paragraphs separated by a space. */
function flattenInlines(nodes: RootContent[]): Inline[] {
  const out: Inline[] = [];
  const sep = () => {
    if (out.length) out.push({ text: " " });
  };
  for (const n of nodes) {
    if (n.type === "paragraph" || n.type === "heading") {
      sep();
      out.push(...inlinesOf(n.children));
    } else if (n.type === "code") {
      sep();
      out.push({ text: n.value, code: true });
    } else if (n.type === "blockquote") {
      sep();
      out.push(...flattenInlines(n.children));
    }
  }
  return out;
}

function collectList(items: ListItem[], depth: number, out: Inline[][]): void {
  for (const li of items) {
    const own: RootContent[] = [];
    const nested: RootContent[] = [];
    for (const c of li.children) (c.type === "list" ? nested : own).push(c);
    const inlines = flattenInlines(own);
    out.push(depth > 0 ? [{ text: INDENT.repeat(depth) }, ...inlines] : inlines);
    for (const l of nested) {
      if (l.type === "list") collectList(l.children, depth + 1, out);
    }
  }
}

function cells(row: TableRow): Inline[][] {
  return row.children.map((c) => inlinesOf(c.children));
}

function blocksOf(nodes: RootContent[]): DocBlock[] {
  const out: DocBlock[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case "heading":
        out.push({
          kind: "heading",
          level: Math.min(n.depth, 4) as 1 | 2 | 3 | 4,
          inlines: inlinesOf(n.children),
        });
        break;
      case "paragraph":
        out.push({ kind: "para", inlines: inlinesOf(n.children) });
        break;
      case "list": {
        const items: Inline[][] = [];
        collectList(n.children, 0, items);
        out.push({ kind: "list", ordered: n.ordered ?? false, items });
        break;
      }
      case "table": {
        const [head, ...rest] = n.children;
        if (head) out.push({ kind: "table", header: cells(head), rows: rest.map(cells) });
        break;
      }
      case "code":
        out.push({ kind: "code", text: n.value });
        break;
      case "blockquote": {
        // quotes are flattened to one block, paragraphs joined by a line break
        const inlines: Inline[] = [];
        for (const c of n.children) {
          const part = flattenInlines([c]);
          if (!part.length) continue;
          if (inlines.length) inlines.push({ text: "\n" });
          inlines.push(...part);
        }
        out.push({ kind: "quote", inlines });
        break;
      }
      case "thematicBreak":
        out.push({ kind: "rule" });
        break;
      case "html":
        if (n.value.trim()) out.push({ kind: "para", inlines: [{ text: n.value.trim() }] });
        break;
      default:
        break;
    }
  }
  return out;
}

export function parseMarkdown(md: string): DocBlock[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(md) as Root;
  return blocksOf(tree.children);
}
