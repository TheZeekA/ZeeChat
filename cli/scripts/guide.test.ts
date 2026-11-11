import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error a plain ES module build script (no types)
import { GITHUB_BLOB, githubSlug, renderGuide } from "./guide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const markdown = fs.readFileSync(path.join(here, "..", "..", "docs", "zeechat-terminal-guide.md"), "utf8");
const html: string = renderGuide(markdown, { version: "9.9.9" });

const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const tocHtml = /<nav[^>]*id="toc"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";

describe("the HTML guide", () => {
  it("has the title and the version", () => {
    expect(html).toContain("<title>ZeeChat Terminal Guide</title>");
    expect(html).toContain("9.9.9");
    expect(html.startsWith("<!doctype html>")).toBe(true);
  });

  it("lists every ## heading in the contents, linked to a heading with that id", () => {
    const sections = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(sections.length).toBeGreaterThan(15);
    for (const s of sections) {
      const slug = githubSlug(s.replace(/`/g, ""));
      expect(tocHtml, s).toContain(`href="#${slug}"`);
      expect(ids.has(slug), s).toBe(true);
    }
  });

  it("makes every in-page link in the Markdown land on a heading", () => {
    const anchors = [...markdown.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1]);
    expect(anchors.length).toBeGreaterThan(10);
    for (const a of anchors) expect(ids.has(a), a).toBe(true);
  });

  it("is self-contained: nothing loaded from elsewhere", () => {
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=["']?https?:/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/<img[^>]+src=["']?https?:/i);
  });

  it("gives code blocks a Copy button and wraps tables for scrolling", () => {
    expect(html).toMatch(/<div class="codeblock"><button[^>]*class="copy"/);
    expect(html).toContain('<div class="table-wrap"><table>');
  });
});

describe("renderGuide on a fixture", () => {
  const fixture = [
    "# Title",
    "",
    "## Section one",
    "",
    "See [the README](../README.md) and [settings](../cli/schema/x.json#top), [one](#section-one), [web](https://example.com).",
    "",
    "<script>alert(1)</script>",
    "",
    "<b onclick=\"x()\">raw</b>",
    "",
    "### Sub `code` part",
    "",
    "## Section one",
    "",
  ].join("\n");
  const out: string = renderGuide(fixture, { version: "1.0.0" });

  it("does not pass raw HTML through", () => {
    expect(out).not.toContain("alert(1)");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("<b>");
  });

  it("rewrites relative repo links to GitHub and keeps the others", () => {
    expect(out).toContain(`href="${GITHUB_BLOB}README.md"`);
    expect(out).toContain(`href="${GITHUB_BLOB}cli/schema/x.json#top"`);
    expect(GITHUB_BLOB).toBe("https://github.com/TheZeekA/ZeeChat/blob/feat/app/");
    expect(out).toContain('href="#section-one"');
    expect(out).toContain('href="https://example.com"');
  });

  it("gives headings GitHub-style ids, numbered when repeated, with an anchor link", () => {
    expect(out).toMatch(/<h2 id="section-one">/);
    expect(out).toMatch(/<h2 id="section-one-1">/);
    expect(out).toMatch(/<h3 id="sub-code-part">/);
    expect(out).toContain('<a class="anchor" href="#sub-code-part"');
  });
});

describe("githubSlug", () => {
  it("matches GitHub's anchors", () => {
    expect(githubSlug("1. What it is, and getting started")).toBe("1-what-it-is-and-getting-started");
    expect(githubSlug("Sessions: carrying on later")).toBe("sessions-carrying-on-later");
    expect(githubSlug("7. Project instructions (AGENTS.md)")).toBe("7-project-instructions-agentsmd");
    expect(githubSlug("tool_output")).toBe("tool_output");
  });
});
