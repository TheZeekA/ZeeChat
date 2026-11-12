import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cleanText, compareVersions, latestOnly, parseEntry, RegistryClient, REGISTRY_ORIGIN, type RegistryFetch } from "./registry";

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");

/** A fetcher answering from recorded JSON; records the URLs asked for. */
function recorded(pages: Record<string, string> | ((url: string) => { status: number; text: string })): RegistryFetch & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(url);
    if (typeof pages === "function") return pages(url);
    const key = Object.keys(pages).find((k) => url.includes(k));
    return key ? { status: 200, text: pages[key] } : { status: 404, text: "" };
  }) as RegistryFetch & { urls: string[] };
  f.urls = urls;
  return f;
}

describe("RegistryClient", () => {
  it("searches /v0.1/servers with search, version=latest, limit and cursor", async () => {
    const f = recorded({ "/v0.1/servers?": fixture("registry-search.json") });
    const c = new RegistryClient({ fetch: f });
    const page = await c.search("github");
    expect(f.urls[0]).toBe(`${REGISTRY_ORIGIN}/v0.1/servers?search=github&version=latest&limit=30`);
    expect(page.entries.map((e) => e.server.name)).toContain("com.mcparmory/github");
    expect(page.nextCursor).toBe("io.github.0Mattias/bettermemory:8.0.0");
    await c.search("github", page.nextCursor);
    expect(f.urls[1]).toContain("&cursor=io.github.0Mattias%2Fbettermemory%3A8.0.0");
  });

  it("an empty search lists everything; 1–2 characters are refused before any request", async () => {
    const f = recorded({ "/v0.1/servers?": fixture("registry-remote.json") });
    const c = new RegistryClient({ fetch: f });
    await c.search("  ");
    expect(f.urls[0]).toBe(`${REGISTRY_ORIGIN}/v0.1/servers?version=latest&limit=30`);
    await expect(c.search("gh")).rejects.toThrow(/at least 3/);
    expect(f.urls).toHaveLength(1);
  });

  it("caches answers for an hour", async () => {
    let now = 1_000;
    const f = recorded({ "/v0.1/servers?": fixture("registry-search.json") });
    const c = new RegistryClient({ fetch: f, now: () => now });
    await c.search("github");
    now += 59 * 60 * 1000;
    await c.search("github");
    expect(f.urls).toHaveLength(1);
    now += 2 * 60 * 1000;
    await c.search("github");
    expect(f.urls).toHaveLength(2);
  });

  it("network errors, bad status and bad JSON give a clear message (and aren't cached)", async () => {
    const c1 = new RegistryClient({ fetch: async () => Promise.reject(new Error("offline\u001b[2J")) });
    await expect(c1.search("abc")).rejects.toThrow(/^Couldn't reach the MCP Registry: offline\[2J$/);
    const f = recorded(() => ({ status: 503, text: "" }));
    await expect(new RegistryClient({ fetch: f }).search("abc")).rejects.toThrow(/answered 503/);
    await expect(new RegistryClient({ fetch: async () => ({ status: 200, text: "<html>" }) }).search("abc")).rejects.toThrow(/can't read/);
  });

  it("latest(name) reads /v0.1/servers/<name>/versions/latest; unknown is undefined", async () => {
    const one = JSON.stringify(JSON.parse(fixture("registry-search.json")).servers[0]);
    const f = recorded({ "/versions/latest": one });
    const c = new RegistryClient({ fetch: f });
    const e = await c.latest("com.mcparmory/github");
    expect(f.urls[0]).toBe(`${REGISTRY_ORIGIN}/v0.1/servers/com.mcparmory%2Fgithub/versions/latest`);
    expect(e?.server.name).toBeDefined();
    const missing = new RegistryClient({ fetch: recorded({}) });
    expect(await missing.latest("x/y")).toBeUndefined();
  });
});

describe("reading registry data", () => {
  it("odd entries: wrong types dropped, nameless ones skipped, older versions filtered", async () => {
    const c = new RegistryClient({ fetch: recorded({ "/v0.1/servers?": fixture("registry-odd.json") }) });
    const page = await c.search("");
    const names = page.entries.map((e) => e.server.name);
    expect(names.filter((n) => n === "io.example/old")).toHaveLength(1);
    expect(page.entries.find((e) => e.server.name === "io.example/old")?.server.version).toBe("1.2.0");
    expect(names).not.toContain(undefined);
    expect(page.nextCursor).toBeUndefined();
  });

  it("without isLatest, the newest version per name is kept", () => {
    const e = (v: string) => parseEntry({ server: { name: "a/b", version: v } })!;
    expect(latestOnly([e("1.9.0"), e("1.10.0"), e("1.2.0")]).map((x) => x.server.version)).toEqual(["1.10.0"]);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.2")).toBe(1);
    expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.9")).toBe(1);
    expect(compareVersions("1.0.1-alpha", "1.0.0")).toBe(1);
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0);
  });

  it("cleanText drops control and format characters, joins lines and caps", () => {
    expect(cleanText("a\u001b[31mb‮c​d\r\ne f")).toBe("a[31mbcd e f");
    const huge = "x".repeat(100_000);
    expect(cleanText(huge, 50)).toHaveLength(50);
    expect(cleanText(huge, 50).endsWith("…")).toBe(true);
  });

  it("a package with thousands of arguments is marked tooMany", () => {
    const e = parseEntry({ server: { name: "a/b", packages: [{ registryType: "npm", identifier: "x", packageArguments: Array.from({ length: 5000 }, () => ({ type: "positional", value: "v" })) }] } });
    expect(e?.server.packages[0].tooMany).toBe(true);
    expect(e?.server.packages[0].packageArguments.length).toBeLessThanOrEqual(100);
  });
});
