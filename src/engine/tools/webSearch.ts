import { search } from "../ipc";
import type { Tool } from "./types";

export const webSearchTool: Tool = {
  definition: {
    name: "web_search",
    description:
      "Search the web for current information, news, documentation, prices, or anything you are unsure about or that may have changed after your training data. Returns titles, URLs and snippets. Follow up with fetch_url to read a result in full.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query. Be specific; include key terms and dates when relevant." },
        max_results: { type: "integer", description: "How many results to return (1-10). Default 5.", minimum: 1, maximum: 10 },
      },
      required: ["query"],
    },
  },
  async run(args, ctx) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return "Error: a non-empty query is required";
    const max = Math.min(10, Math.max(1, Number(args.max_results) || 5));
    const cfg = ctx.settings.tools.webSearch;
    const results = await search.webSearch(cfg.engine, query, max, cfg.searxngUrl || undefined);
    if (!results.length) return `No results found for "${query}".`;
    return results
      .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
      .join("\n\n");
  },
};
