// Builds cli/dist/zeechat-guide.html: the user guide (docs/zeechat-terminal-guide.md, the source of
// truth) as one self-contained page for a desktop browser. `npm run build:guide`; build.mjs runs it
// too, so a release build always ships a fresh copy. Never edit the HTML by hand.
//
// - Markdown -> HTML with unified/remark-parse/remark-gfm/remark-rehype/hast-util-to-html (already
//   installed; build time only, nothing goes into the terminal program). Raw HTML in the Markdown is
//   dropped (remark-rehype's default), so the page holds only what the Markdown says.
// - Headings get GitHub-style ids, so the guide's own `#anchor` links work as they do on GitHub.
//   Relative links into the repo become GitHub URLs.
// - Works offline: inline CSS and script, no fonts, images or anything else from the network.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toHtml } from "hast-util-to-html";
import { toString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(here, "..", "..");

export const SOURCE = path.join(repoDir, "docs", "zeechat-terminal-guide.md");
export const OUTPUT = path.join(repoDir, "cli", "dist", "zeechat-guide.html");
/** Relative links in the guide are relative to docs/; they open on GitHub. */
export const GITHUB_BLOB = "https://github.com/TheZeekA/ZeeChat/blob/feat/app/";
const SOURCE_DIR = "docs";

/** GitHub's heading anchor (github-slugger): lower case, punctuation dropped, each space a hyphen. */
export function githubSlug(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A link into the repo (`../README.md`, `x.md#part`) as its GitHub URL; anything else unchanged. */
function repoLink(url) {
  if (!url || url.startsWith("#") || url.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  const hash = url.indexOf("#");
  const file = hash >= 0 ? url.slice(0, hash) : url;
  const frag = hash >= 0 ? url.slice(hash) : "";
  const resolved = path.posix.normalize(path.posix.join(SOURCE_DIR, file));
  if (resolved.startsWith("..")) return url;
  return GITHUB_BLOB + resolved + frag;
}

const el = (tagName, properties, children = []) => ({ type: "element", tagName, properties, children });
const txt = (value) => ({ type: "text", value });

/** Code blocks get a Copy button, tables a scrolling wrapper, quotes the callout look, headings an anchor. */
function decorate(node) {
  if (!node.children) return;
  node.children = node.children.map((child) => {
    if (child.type !== "element") return child;
    decorate(child);
    if (/^h[1-6]$/.test(child.tagName) && child.properties?.id) {
      child.children.push(el("a", { className: ["anchor"], href: `#${child.properties.id}`, ariaLabel: "Link to this section" }, [txt("#")]));
      return child;
    }
    if (child.tagName === "pre") {
      return el("div", { className: ["codeblock"] }, [el("button", { type: "button", className: ["copy"], ariaLabel: "Copy the code" }, [txt("Copy")]), child]);
    }
    if (child.tagName === "table") return el("div", { className: ["table-wrap"] }, [child]);
    if (child.tagName === "blockquote") child.properties = { ...child.properties, className: ["callout"] };
    return child;
  });
}

/** The `##` sections with their `###` subsections. */
function tocHtml(headings) {
  const sections = [];
  for (const h of headings) {
    if (h.depth === 2) sections.push({ ...h, subs: [] });
    else if (h.depth === 3 && sections.length) sections[sections.length - 1].subs.push(h);
  }
  const link = (h) => `<a href="#${esc(h.id)}" data-id="${esc(h.id)}">${esc(h.text)}</a>`;
  const items = sections.map((s) => {
    if (!s.subs.length) return `<li class="toc-sec"><div class="toc-row"><span class="toc-spacer"></span>${link(s)}</div></li>`;
    return (
      `<li class="toc-sec"><div class="toc-row"><button type="button" class="toc-toggle" aria-expanded="false" aria-label="Show the parts of ${esc(s.text)}"></button>${link(s)}</div>` +
      `<ul class="toc-sub" hidden>${s.subs.map((h) => `<li>${link(h)}</li>`).join("")}</ul></li>`
    );
  });
  return `<ul class="toc">${items.join("")}</ul>`;
}

/** The whole page for the guide's Markdown. */
export function renderGuide(markdown, { version }) {
  const proc = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
  const mdast = proc.parse(markdown);

  const headings = [];
  const seen = new Map();
  visit(mdast, (node) => {
    if (node.type === "link" || node.type === "definition") node.url = repoLink(node.url);
    if (node.type !== "heading") return;
    const text = toString(node);
    const base = githubSlug(text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const id = n ? `${base}-${n}` : base;
    node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } };
    headings.push({ depth: node.depth, text, id });
  });

  const hast = proc.runSync(mdast);
  decorate(hast);
  const body = toHtml(hast);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="cli/scripts/guide.mjs from docs/zeechat-terminal-guide.md">
<title>ZeeChat Terminal Guide</title>
<style>${CSS}</style>
<script>${HEAD_SCRIPT}</script>
</head>
<body>
<a class="skip" href="#content">Skip to the guide</a>
<header class="topbar">
  <button type="button" class="menu" id="menu" aria-expanded="false" aria-controls="sidebar">Contents</button>
  <a class="brand" href="#top"><span class="mark" aria-hidden="true"></span><span class="name">ZeeChat Terminal Guide</span></a>
  <span class="version">Version ${esc(version)}</span>
  <button type="button" class="theme" id="theme" aria-label="Switch between light and dark">Dark</button>
</header>
<div class="layout" id="top">
<aside class="sidebar" id="sidebar">
  <div class="search">
    <input type="search" id="search" placeholder="Search the guide" aria-label="Search the guide" autocomplete="off" spellcheck="false">
    <div class="search-count" id="search-count" aria-live="polite"></div>
  </div>
  <nav id="toc" aria-label="Contents">${tocHtml(headings)}</nav>
</aside>
<main id="content" class="content">
${body}
<footer class="foot">ZeeChat ${esc(version)} · built from docs/zeechat-terminal-guide.md · open <code>/guide</code> in zeechat or run <code>zeechat --guide</code> to come back here</footer>
</main>
</div>
<button type="button" class="to-top" id="to-top" hidden>Back to top</button>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// Electric Scarlet (#FF1744) marks things; text in the accent uses a darker (light theme) or
// lighter (dark theme) scarlet so it keeps WCAG AA contrast on the page background.
const CSS = `
:root {
  --bg: #ffffff; --bg-soft: #f6f6f8; --bg-side: #fafafb; --text: #1b1b1f; --muted: #555561;
  --border: #e3e3e9; --accent: #FF1744; --accent-text: #c4001d; --code-bg: #f2f2f5; --code-text: #2a2a31;
  --zebra: #f8f8fa; --callout-bg: #fff3f5; --mark-bg: #ffe27a; --mark-text: #1b1b1f; --mark-now: #ffb020;
  --shadow: 0 6px 24px rgba(0,0,0,.12);
  color-scheme: light;
}
:root[data-theme="dark"] {
  --bg: #121216; --bg-soft: #1a1a20; --bg-side: #16161b; --text: #e8e8ee; --muted: #a8a8b5;
  --border: #2d2d36; --accent: #FF1744; --accent-text: #ff6b81; --code-bg: #1d1d24; --code-text: #e3e3ea;
  --zebra: #17171c; --callout-bg: #251519; --mark-bg: #7a5a00; --mark-text: #ffffff; --mark-now: #b06a00;
  --shadow: 0 6px 24px rgba(0,0,0,.5);
  color-scheme: dark;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #121216; --bg-soft: #1a1a20; --bg-side: #16161b; --text: #e8e8ee; --muted: #a8a8b5;
    --border: #2d2d36; --accent: #FF1744; --accent-text: #ff6b81; --code-bg: #1d1d24; --code-text: #e3e3ea;
    --zebra: #17171c; --callout-bg: #251519; --mark-bg: #7a5a00; --mark-text: #ffffff; --mark-now: #b06a00;
    --shadow: 0 6px 24px rgba(0,0,0,.5);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 16px/1.65 "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif;
}
a { color: var(--accent-text); text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
.skip { position: absolute; left: -999px; top: 8px; background: var(--bg); padding: 6px 10px; z-index: 50; }
.skip:focus { left: 8px; }

.topbar {
  position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 14px;
  height: 56px; padding: 0 20px; background: var(--bg); border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 10px; color: var(--text); text-decoration: none; font-weight: 650; font-size: 17px; }
.mark { width: 14px; height: 14px; background: var(--accent); transform: rotate(45deg); border-radius: 2px; flex: none; }
.version { color: var(--muted); font-size: 14px; }
.topbar button, .to-top {
  font: inherit; font-size: 14px; color: var(--text); background: var(--bg-soft);
  border: 1px solid var(--border); border-radius: 8px; padding: 5px 12px; cursor: pointer;
}
.topbar button:hover, .to-top:hover { border-color: var(--accent); }
.theme { margin-left: auto; }
.menu { display: none; }

.layout { display: grid; grid-template-columns: 300px minmax(0, 1fr); }
.sidebar {
  position: sticky; top: 56px; height: calc(100vh - 56px); overflow-y: auto;
  background: var(--bg-side); border-right: 1px solid var(--border); padding: 16px 12px 40px;
}
.search { position: sticky; top: -16px; background: var(--bg-side); padding: 0 4px 10px; margin-top: -16px; padding-top: 16px; z-index: 1; }
.search input {
  width: 100%; font: inherit; font-size: 14px; color: var(--text); background: var(--bg);
  border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px;
}
.search input:focus { border-color: var(--accent); outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent); }
.search-count { color: var(--muted); font-size: 12.5px; min-height: 1em; padding: 4px 2px 0; }
.toc, .toc-sub { list-style: none; margin: 0; padding: 0; }
.toc { font-size: 14px; line-height: 1.4; }
.toc-row { display: flex; align-items: flex-start; }
.toc-toggle, .toc-spacer { flex: none; width: 22px; height: 26px; }
.toc-toggle { border: 0; background: none; padding: 0; cursor: pointer; color: var(--muted); border-radius: 4px; }
.toc-toggle::before { content: ""; display: inline-block; border: 5px solid transparent; border-left: 6px solid currentColor; border-right: 0; margin-left: 6px; transition: transform .15s; }
.toc-toggle[aria-expanded="true"]::before { transform: rotate(90deg); }
.toc-toggle:hover { color: var(--text); }
.toc a { display: block; flex: 1; color: var(--text); text-decoration: none; padding: 4px 8px; border-radius: 6px; border-left: 3px solid transparent; }
.toc a:hover { background: var(--bg-soft); }
.toc-sub { margin: 2px 0 6px 22px; }
.toc-sub a { color: var(--muted); font-size: 13.5px; padding: 3px 8px; }
.toc-sub a:hover { color: var(--text); }
.toc a.active { color: var(--accent-text); border-left-color: var(--accent); background: var(--bg-soft); font-weight: 600; }
.toc .toc-sec > .toc-row > a.current { font-weight: 600; }
.toc li.filtered-out { display: none; }

.content { max-width: 820px; width: 100%; padding: 28px 30px 80px; margin: 0 auto; }
.content > * { max-width: 760px; }
h1, h2, h3, h4 { line-height: 1.3; scroll-margin-top: 72px; position: relative; }
h1 { font-size: 2em; margin: 0.2em 0 0.6em; }
h2 { font-size: 1.55em; margin: 2.2em 0 0.7em; padding-top: 0.6em; border-top: 1px solid var(--border); }
h2::before { content: ""; display: inline-block; width: 6px; height: 0.9em; background: var(--accent); border-radius: 2px; margin-right: 10px; vertical-align: -0.08em; }
h3 { font-size: 1.22em; margin: 1.8em 0 0.5em; }
h4 { font-size: 1.05em; margin: 1.5em 0 0.4em; }
hr + h2 { border-top: 0; padding-top: 0; margin-top: 1.2em; }
.anchor { margin-left: 8px; color: var(--accent-text); text-decoration: none; opacity: 0; font-weight: 400; }
h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor, .anchor:focus { opacity: 1; }
p, ul, ol { margin: 0 0 1em; }
li { margin: 0.25em 0; }
li > p { margin: 0.3em 0; }
hr { border: 0; border-top: 1px solid var(--border); margin: 2em 0; }
strong { font-weight: 650; }
code, pre, kbd { font-family: "Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace; }
:not(pre) > code {
  font-size: 0.9em; background: var(--code-bg); color: var(--code-text);
  border: 1px solid var(--border); border-radius: 5px; padding: 0.08em 0.38em; overflow-wrap: anywhere;
}
.codeblock { position: relative; margin: 0 0 1.2em; }
pre {
  margin: 0; background: var(--code-bg); color: var(--code-text); border: 1px solid var(--border);
  border-radius: 10px; padding: 14px 16px; overflow-x: auto; font-size: 14px; line-height: 1.5; tab-size: 2;
}
.copy {
  position: absolute; top: 8px; right: 8px; font: inherit; font-size: 12.5px; color: var(--muted);
  background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 2px 9px; cursor: pointer; opacity: .85;
}
.copy:hover, .copy:focus-visible { opacity: 1; color: var(--text); border-color: var(--accent); }
.table-wrap { overflow-x: auto; margin: 0 0 1.2em; border: 1px solid var(--border); border-radius: 10px; }
table { border-collapse: collapse; width: 100%; font-size: 14.5px; }
th, td { text-align: left; vertical-align: top; padding: 8px 12px; border-bottom: 1px solid var(--border); }
th { background: var(--bg-soft); font-weight: 650; white-space: nowrap; }
tbody tr:nth-child(even) { background: var(--zebra); }
tbody tr:last-child td { border-bottom: 0; }
.callout { margin: 0 0 1.2em; padding: 10px 16px; background: var(--callout-bg); border-left: 4px solid var(--accent); border-radius: 0 8px 8px 0; }
.callout > :last-child { margin-bottom: 0; }
mark.hit { background: var(--mark-bg); color: var(--mark-text); border-radius: 2px; }
mark.hit.now { background: var(--mark-now); outline: 2px solid var(--mark-now); }
.foot { margin-top: 4em; padding-top: 1em; border-top: 1px solid var(--border); color: var(--muted); font-size: 13.5px; }
.to-top { position: fixed; right: 20px; bottom: 20px; z-index: 15; box-shadow: var(--shadow); background: var(--bg); }

@media (max-width: 900px) {
  .menu { display: inline-block; }
  .version { display: none; }
  .layout { display: block; }
  .sidebar {
    display: none; position: fixed; top: 56px; left: 0; right: 0; height: auto; max-height: calc(100vh - 56px);
    border-right: 0; border-bottom: 1px solid var(--border); box-shadow: var(--shadow); z-index: 18;
  }
  body.menu-open .sidebar { display: block; }
  .content { padding: 20px 16px 80px; }
  .brand .name { font-size: 16px; }
}
@media print {
  .topbar, .sidebar, .to-top, .copy, .anchor, .skip { display: none !important; }
  .layout { display: block; }
  .content { max-width: none; padding: 0; }
  .content > * { max-width: none; }
  body { background: #fff; color: #000; font-size: 11pt; }
  a { color: #000; }
  pre { white-space: pre-wrap; overflow: visible; border-color: #bbb; background: #f5f5f5; color: #000; }
  .table-wrap { overflow: visible; border-color: #bbb; }
  h2 { break-before: auto; break-after: avoid; } h3, h4 { break-after: avoid; }
  pre, table, .callout { break-inside: avoid; }
}
`;

// Before the page paints: the remembered light/dark choice (none: the system's).
const HEAD_SCRIPT = `try{var t=localStorage.getItem("zeechat-guide-theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t);}catch(e){}`;

const SCRIPT = `
(function () {
  "use strict";
  var root = document.documentElement;
  var KEY = "zeechat-guide-theme";

  // Light / dark toggle, remembered when the browser allows it.
  var themeBtn = document.getElementById("theme");
  function effectiveTheme() {
    var t = root.getAttribute("data-theme");
    if (t === "light" || t === "dark") return t;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function labelTheme() { themeBtn.textContent = effectiveTheme() === "dark" ? "Light" : "Dark"; }
  themeBtn.addEventListener("click", function () {
    var next = effectiveTheme() === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem(KEY, next); } catch (e) {}
    labelTheme();
  });
  if (window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (mq.addEventListener) mq.addEventListener("change", labelTheme);
  }
  labelTheme();

  // Contents menu on narrow windows.
  var menu = document.getElementById("menu");
  function setMenu(open) {
    document.body.classList.toggle("menu-open", open);
    menu.setAttribute("aria-expanded", open ? "true" : "false");
  }
  menu.addEventListener("click", function () { setMenu(!document.body.classList.contains("menu-open")); });

  // Collapsible sections in the contents.
  var toc = document.getElementById("toc");
  function expand(sec, open) {
    var btn = sec.querySelector(".toc-toggle");
    var sub = sec.querySelector(".toc-sub");
    if (!btn || !sub) return;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    sub.hidden = !open;
  }
  toc.addEventListener("click", function (e) {
    var btn = e.target.closest(".toc-toggle");
    if (btn) { expand(btn.closest(".toc-sec"), btn.getAttribute("aria-expanded") !== "true"); return; }
    if (e.target.closest("a")) setMenu(false);
  });

  // The section in view, highlighted in the contents.
  var links = {};
  Array.prototype.forEach.call(toc.querySelectorAll("a[data-id]"), function (a) { links[a.getAttribute("data-id")] = a; });
  var heads = Array.prototype.filter.call(document.querySelectorAll("#content h2[id], #content h3[id]"), function (h) { return links[h.id]; });
  var current = null;
  function track() {
    var hit = null;
    for (var i = 0; i < heads.length; i++) {
      if (heads[i].getBoundingClientRect().top < 110) hit = heads[i]; else break;
    }
    var a = hit ? links[hit.id] : null;
    if (a === current) return;
    if (current) current.classList.remove("active");
    Array.prototype.forEach.call(toc.querySelectorAll("a.current"), function (x) { x.classList.remove("current"); });
    current = a;
    if (!a) return;
    a.classList.add("active");
    var sec = a.closest(".toc-sec");
    if (sec) {
      var top = sec.querySelector(".toc-row > a");
      if (top && top !== a) top.classList.add("current");
      if (!searching) expand(sec, true);
    }
    var side = document.getElementById("sidebar");
    var r = a.getBoundingClientRect(), s = side.getBoundingClientRect();
    if (r.top < s.top + 60 || r.bottom > s.bottom) side.scrollTop += r.top - s.top - s.height / 3;
  }

  // Back to top.
  var toTop = document.getElementById("to-top");
  toTop.addEventListener("click", function () { window.scrollTo(0, 0); });
  var queued = false;
  window.addEventListener("scroll", function () {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      toTop.hidden = window.scrollY < 600;
      track();
    });
  }, { passive: true });
  track();

  // Copy buttons.
  document.addEventListener("click", function (e) {
    var btn = e.target.closest(".copy");
    if (!btn) return;
    var pre = btn.parentNode.querySelector("pre");
    var text = pre ? pre.innerText.replace(/\\n$/, "") : "";
    function done(ok) {
      btn.textContent = ok ? "Copied" : "Press Ctrl+C";
      setTimeout(function () { btn.textContent = "Copy"; }, 1500);
    }
    function fallback() {
      var range = document.createRange();
      range.selectNodeContents(pre);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (err) {}
      done(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
    else fallback();
  });

  // Search: filters the contents and marks the matches in the page.
  var input = document.getElementById("search");
  var count = document.getElementById("search-count");
  var content = document.getElementById("content");
  var marks = [];
  var at = -1;
  var searching = false;
  var MAX = 1000;
  function clearMarks() {
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i], p = m.parentNode;
      if (!p) continue;
      p.replaceChild(document.createTextNode(m.textContent), m);
      p.normalize();
    }
    marks = [];
    at = -1;
  }
  function markAll(q) {
    var walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentNode;
        if (!p || p.closest(".copy, .anchor, script, style")) return NodeFilter.FILTER_REJECT;
        return n.nodeValue.toLowerCase().indexOf(q) >= 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (var i = 0; i < nodes.length && marks.length < MAX; i++) {
      var node = nodes[i];
      var idx;
      while (node && marks.length < MAX && (idx = node.nodeValue.toLowerCase().indexOf(q)) >= 0) {
        var hit = node.splitText(idx);
        node = hit.splitText(q.length);
        var m = document.createElement("mark");
        m.className = "hit";
        hit.parentNode.replaceChild(m, hit);
        m.appendChild(hit);
        marks.push(m);
      }
    }
  }
  function filterToc(q) {
    Array.prototype.forEach.call(toc.querySelectorAll(".toc-sec"), function (sec) {
      var top = sec.querySelector(".toc-row > a");
      var secHit = !q || top.textContent.toLowerCase().indexOf(q) >= 0;
      var anySub = false;
      Array.prototype.forEach.call(sec.querySelectorAll(".toc-sub li"), function (li) {
        var hit = !q || secHit || li.textContent.toLowerCase().indexOf(q) >= 0;
        if (q && !secHit && hit) anySub = true;
        li.classList.toggle("filtered-out", !hit);
      });
      sec.classList.toggle("filtered-out", !(secHit || anySub));
      if (q) expand(sec, anySub);
    });
  }
  function go(step) {
    if (!marks.length) return;
    if (at >= 0) marks[at].classList.remove("now");
    at = (at + step + marks.length) % marks.length;
    marks[at].classList.add("now");
    marks[at].scrollIntoView({ block: "center" });
    count.textContent = (at + 1) + " of " + marks.length + (marks.length >= MAX ? "+" : "") + " · Enter for next";
  }
  var timer = 0;
  function run() {
    var q = input.value.trim().toLowerCase();
    clearMarks();
    searching = q.length >= 2;
    filterToc(searching ? q : "");
    if (!searching) { count.textContent = ""; current = null; track(); return; }
    markAll(q);
    count.textContent = marks.length ? marks.length + (marks.length >= MAX ? "+" : "") + (marks.length === 1 ? " match" : " matches") + " · Enter to go" : "No matches";
  }
  input.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(run, 150); });
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); clearTimeout(timer); if (!marks.length) run(); go(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { input.value = ""; run(); }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "/" && document.activeElement !== input && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      e.preventDefault();
      if (window.innerWidth <= 900) setMenu(true);
      input.focus();
    }
  });
})();
`;

/** Writes cli/dist/zeechat-guide.html from the guide and package.json's version. */
export function buildGuide({ source = SOURCE, output = OUTPUT } = {}) {
  const { version } = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8"));
  const html = renderGuide(fs.readFileSync(source, "utf8"), { version });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, html);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = buildGuide();
  console.log(`built ${path.relative(repoDir, out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
}
