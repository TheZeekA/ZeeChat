import { fetch as ipcFetch } from "../ipc";
import type { Tool } from "./types";

/** Starts the result for a page without readable text (pages that render with JavaScript). */
export const NO_READABLE_TEXT = "No readable text:";

export const fetchUrlTool: Tool = {
  definition: {
    name: "fetch_url",
    description:
      "Fetch a web page or text/JSON document by URL and return its readable text content (scripts, navigation and ads removed). Use it to read an article, documentation page or search result in full.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to fetch." },
      },
      required: ["url"],
    },
  },
  async run(args) {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) return "Error: url must be an absolute http or https URL";
    const page = await ipcFetch.readable(url);
    const head = [page.title ? `Title: ${page.title}` : null, `URL: ${page.url}`].filter(Boolean).join("\n");
    // Say so explicitly: a title-only result looks like a successful read, and the model tries the page again.
    if (!page.text.trim()) {
      return `${head}\n\n${NO_READABLE_TEXT} this page probably needs JavaScript to show its content. Try a different source.`;
    }
    return `${head}\n\n${page.text}`;
  },
};
