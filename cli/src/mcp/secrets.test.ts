import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHost } from "@tauri-apps/api/core";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost } from "../host/fakeHost";
import { cliSecretKey, deleteCliSecret, MissingSecretError, resolveSecretEnv, secretVars, setCliSecret } from "./secrets";

describe("cliSecretKey", () => {
  it("names the terminal-only Credential Manager entry", () => {
    expect(cliSecretKey("github", "GITHUB_TOKEN")).toBe("zeechat-cli-mcp:github:GITHUB_TOKEN");
  });
});

describe("secretVars", () => {
  it("lists the {secret:} variables a server's env names, once each", () => {
    expect(secretVars({ A: "{secret:TOKEN}", B: "Bearer {secret:TOKEN} {secret:OTHER}", C: "plain" })).toEqual(["TOKEN", "OTHER"]);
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
    const r = await resolveSecretEnv("gh", { GITHUB_TOKEN: "{secret:TOKEN}", AUTH: "Bearer {secret:TOKEN}", ORG: "{secret:ORG}", PLAIN: "1" }, get);
    expect(r.env).toEqual({ GITHUB_TOKEN: "ghp_stored_token_1", AUTH: "Bearer ghp_stored_token_1", ORG: "acme-org", PLAIN: "1" });
    expect([...r.values].sort()).toEqual(["acme-org", "ghp_stored_token_1"]);
  });

  it("reads only the server's own entries", async () => {
    const asked: string[] = [];
    await expect(
      resolveSecretEnv("other", { T: "{secret:TOKEN}" }, async (k) => {
        asked.push(k);
        return store[k] ?? null;
      }),
    ).rejects.toThrow("Missing secret TOKEN; set it in /mcp");
    expect(asked).toEqual(["zeechat-cli-mcp:other:TOKEN"]);
  });

  it("a missing or empty secret is a MissingSecretError naming the variable", async () => {
    const e = await resolveSecretEnv("gh", { X: "{secret:NOPE}" }, get).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MissingSecretError);
    expect((e as Error).message).toBe("Missing secret NOPE; set it in /mcp");
    await expect(resolveSecretEnv("gh", { X: "{secret:EMPTY}" }, async () => "")).rejects.toThrow("Missing secret EMPTY; set it in /mcp");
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

  it("refuse a bad variable name or a value over 4 KB before asking the host", async () => {
    await expect(setCliSecret("gh", "BAD NAME", "v")).rejects.toThrow();
    await expect(setCliSecret("gh", "TOKEN", "x".repeat(4097))).rejects.toThrow("at most 4 KB");
    expect(fake.requests).toEqual([]);
  });
});
