import { memo, type ComponentProps } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CodeBlock } from "./CodeBlock";

export interface MarkdownProps {
  source: string;
  className?: string;
}

function extractText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (typeof node === "object" && "props" in (node as object)) {
    return extractText((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

/** Model output is untrusted: only web and mail links may leave the app. */
const isOpenableUrl = (href: string) => /^(https?:\/\/|mailto:)/i.test(href);

const components: ComponentProps<typeof ReactMarkdown>["components"] = {
  a({ href, children }) {
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href && isOpenableUrl(href)) void openUrl(href);
        }}
        title={href}
      >
        {children}
      </a>
    );
  },
  img({ src, alt }) {
    // Remote images in model output can leak chat content through the URL (and the CSP blocks
    // them anyway), so they become plain links the user can choose to open.
    const url = typeof src === "string" ? src : "";
    if (url.startsWith("data:image/")) return <img src={url} alt={alt ?? ""} />;
    const label = alt || url || "image";
    if (!isOpenableUrl(url)) return <span>[{label}]</span>;
    return (
      <a
        href={url}
        onClick={(e) => {
          e.preventDefault();
          void openUrl(url);
        }}
        title={url}
      >
        [image: {label}]
      </a>
    );
  },
  pre({ children }) {
    // The child is a <code> element carrying the language class.
    const child = Array.isArray(children) ? children[0] : children;
    const props = (child as { props?: { className?: string; children?: unknown } })?.props ?? {};
    const lang = /language-([\w+-]+)/.exec(props.className ?? "")?.[1];
    const code = extractText(props.children).replace(/\n$/, "");
    return <CodeBlock code={code} lang={lang} />;
  },
};

export const Markdown = memo(function Markdown({ source, className }: MarkdownProps) {
  return (
    <div className={`md selectable ${className ?? ""}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={components} skipHtml>
        {source}
      </ReactMarkdown>
    </div>
  );
});
