import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHost } from "@tauri-apps/api/core";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost } from "../host/fakeHost";
import { cliSecretKey, deleteCliSecret, MissingSecretError, resolveSecretEnv, secretVars, setCliSecret } from "./secrets";

describe("cliSecretKey", () => {
  it("names the terminal-only Credential Manager entry", () => {
    expect(cliSecretKey("github", "GITHUB_TOKEN")).toBe("zeechat-cli-mcp:github:GITHUB_TOKEN");
    // Credential Manager names are case-insensitive: one entry per server whatever its case.
    expect(cliSecretKey("GitHub", "GITHUB_TOKEN")).toBe("zeechat-cli-mcp:github:GITHUB_TOKEN");
  });
});

describe("secretVars", () => {
  it("lists the whole-value {secret:} variables a server's env names, once each", () => {
    expect(secretVars({ A: "{secret:TOKEN}", B: "{secret:TOKEN}", D: "{secret:OTHER}", C: "plain", E: "x {secret:MIXED}" })).toEqual(["TOKEN", "OTHER"]);
    expect(secretVars(undefined)).toEqual([]);
  });
});

describe("resolveSecretEnv", () => {
  const store: Record<string, string> = {
    "zeechat-cli-mcp:gh:TOKEN": "ghp_stored_token_1",
    "zeechat-cli-mcp:gh:ORG": "acme-org",
  };
  const get = async (key: string) => store[key] ?? null;

  it("replaces each placeholder with the server's stored value and returns the values", async () => {
    const r = await resolveSecretEnv("GH", { GITHUB_TOKEN: "{secret:TOKEN}", AGAIN: "{secret:TOKEN}", ORG: "{secret:ORG}", PLAIN: "1" }, get);
    expect(r.env).toEqual({ GITHUB_TOKEN: "ghp_stored_token_1", AGAIN: "ghp_stored_token_1", ORG: "acme-org", PLAIN: "1" });
    expect([...r.values].sort()).toEqual(["acme-org", "ghp_stored_token_1"]);
  });

  it("reads only the server's own entries", async () => {
    const asked: string[] = [];
    await expect(
      resolveSecretEnv("other", { T: "{secret:TOKEN}" }, async (k) => {
        asked.push(k);
        return store[k] ?? null;
      }),
    ).rejects.toThrow("Missing secret TOKEN; remove and reinstall the server in /mcp, or add the Windows credential zeechat-cli-mcp:other:TOKEN");
    expect(asked).toEqual(["zeechat-cli-mcp:other:TOKEN"]);
  });

  it("a missing or empty secret is a MissingSecretError naming the variable", async () => {
    const e = await resolveSecretEnv("gh", { X: "{secret:NOPE}" }, get).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MissingSecretError);
    expect((e as Error).message).toBe("Missing secret NOPE; remove and reinstall the server in /mcp, or add the Windows credential zeechat-cli-mcp:gh:NOPE");
    await expect(resolveSecretEnv("GH", { X: "{secret:EMPTY}" }, async () => "")).rejects.toThrow(
      "Missing secret EMPTY; remove and reinstall the server in /mcp, or add the Windows credential zeechat-cli-mcp:gh:EMPTY",
    );
  });

  it("an env without placeholders never reads the store", async () => {
    const r = await resolveSecretEnv("gh", { A: "1" }, async () => {
      throw new Error("should not be read");
    });
    expect(r).toEqual({ env: { A: "1" }, values: [] });
  });
});

describe("setCliSecret / deleteCliSecret", () => {
  let fake: FakeHost;
  let client: HostClient;
  beforeEach(() => {
    fake = createFakeHost((req, h) => h.reply(req.id, null));
    client = new HostClient(fake.proc);
    setHost(client);
  });
  afterEach(async () => {
    setHost(undefined);
    await client.stop();
  });

  it("send the terminal-only key to the host", async () => {
    await setCliSecret("gh", "TOKEN", "value-1");
    await deleteCliSecret("gh", "TOKEN");
    expect(fake.requests.map((r) => [r.cmd, r.args])).toEqual([
      ["set_cli_secret", { key: "zeechat-cli-mcp:gh:TOKEN", value: "value-1" }],
      ["delete_cli_secret", { key: "zeechat-cli-mcp:gh:TOKEN" }],
    ]);
  });

  it("refuse a bad variable name or a value over 1280 UTF-16 units before asking the host", async () => {
    await expect(setCliSecret("gh", "BAD NAME", "v")).rejects.toThrow();
    await expect(setCliSecret("gh", "TOKEN", "x".repeat(1281))).rejects.toThrow("Too long to store in Windows Credential Manager (max 1280 characters).");
    await expect(setCliSecret("gh", "TOKEN", "\u{1F600}".repeat(641))).rejects.toThrow("max 1280 characters");
    expect(fake.requests).toEqual([]);
  });
});

describe("resolveSecretEnv refusals", () => {
  const never = async () => {
    throw new Error("should not be read");
  };
  it("an invalid name says so, not 'Missing secret'", async () => {
    await expect(resolveSecretEnv("gh", { X: "{secret:not ok}" }, never)).rejects.toThrow('Invalid secret name "not ok"');
  });
  it("{secret:} text that is not the whole value is refused", async () => {
    await expect(resolveSecretEnv("gh", { X: "Bearer {secret:T}" }, never)).rejects.toThrow("X: a {secret:} placeholder must be the whole value");
  });
});
