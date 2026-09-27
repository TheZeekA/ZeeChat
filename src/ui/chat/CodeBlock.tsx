import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { isDarkMode } from "../useTheme";

const highlightCache = new Map<string, string>();

async function highlight(code: string, lang: string, dark: boolean): Promise<string> {
  const key = `${dark ? "d" : "l"}:${lang}:${code}`;
  const cached = highlightCache.get(key);
  if (cached) return cached;
  const { codeToHtml } = await import("shiki");
  let html: string;
  try {
    html = await codeToHtml(code, { lang, theme: dark ? "github-dark" : "github-light" });
  } catch {
    html = await codeToHtml(code, { lang: "text", theme: dark ? "github-dark" : "github-light" });
  }
  if (highlightCache.size > 200) highlightCache.clear();
  highlightCache.set(key, html);
  return html;
}

export interface CodeBlockProps {
  code: string;
  lang?: string;
}

export function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // clipboard unavailable
    }
  };
  return { copied, copy };
}

export function CodeBlock({ code, lang }: CodeBlockProps) {
  const [html, setHtml] = useState<string | null>(null);
  const { copied, copy } = useCopy(code);
  const language = (lang || "text").toLowerCase();

  useEffect(() => {
    let cancelled = false;
    const dark = isDarkMode();
    void highlight(code, language, dark).then((h) => {
      if (!cancelled) setHtml(h);
    });
    const observer = new MutationObserver(() => {
      void highlight(code, language, isDarkMode()).then((h) => {
        if (!cancelled) setHtml(h);
      });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [code, language]);

  return (
    <div className="codeblock my-3 overflow-hidden rounded-xl border border-line bg-code text-[0.875rem]">
      <div className="flex items-center justify-between bg-code-header px-3 py-1.5 text-xs text-secondary">
        <span>{language}</span>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="Copy code"
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs hover:bg-hover hover:text-primary"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <div className="selectable">
        {html ? (
          <div dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <pre>
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
