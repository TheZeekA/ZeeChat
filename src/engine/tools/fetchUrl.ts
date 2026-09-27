import { fetch as ipcFetch } from "../ipc";
import type { Tool } from "./types";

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
    return `${head}\n\n${page.text}`;
  },
};
