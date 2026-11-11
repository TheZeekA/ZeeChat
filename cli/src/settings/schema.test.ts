import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parse } from "jsonc-parser";
import { z } from "zod";
import { durationMs, settingsJsonSchema } from "./schema";

const schemaFile = path.join(import.meta.dirname, "..", "..", "schema", "zeechat-terminal-settings.schema.json");
const example = parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "spec-example.jsonc"), "utf8"), [], { allowTrailingComma: true });

describe("the shipped JSON Schema", () => {
  const json = JSON.parse(fs.readFileSync(schemaFile, "utf8"));
  // Rebuild a validator from the JSON alone, so this checks the file editors will use.
  const fromFile = z.fromJSONSchema(json);

  it("is draft 2020-12 and up to date with the zod schema (run npm run build:schema)", () => {
    expect(json.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(json).toEqual(settingsJsonSchema());
  });

  it("accepts the spec's full example", () => {
    const r = fromFile.safeParse(example);
    expect(r.error?.issues ?? []).toEqual([]);
  });

  it('rejects { "theme": 3 }', () => {
    expect(fromFile.safeParse({ theme: 3 }).success).toBe(false);
  });

  it("rejects unknown top-level keys and accepts $schema", () => {
    expect(fromFile.safeParse({ permisions: {} }).success).toBe(false);
    expect(fromFile.safeParse({ $schema: "file:///x.json" }).success).toBe(true);
  });

  it("durations accept strings and numbers, not other text", () => {
    expect(fromFile.safeParse({ shell: { timeout: "30s" } }).success).toBe(true);
    expect(fromFile.safeParse({ shell: { timeout: 1500 } }).success).toBe(true);
    expect(fromFile.safeParse({ shell: { timeout: "soon" } }).success).toBe(false);
    expect(fromFile.safeParse({ shell: { timeout: 0 } }).success).toBe(false);
    expect(fromFile.safeParse({ shell: { timeout: "0s" } }).success).toBe(false);
    expect(fromFile.safeParse({ shell: { timeout: "0.5s" } }).success).toBe(true);
  });
});

describe("durationMs", () => {
  it("converts units", () => {
    expect(durationMs("250ms")).toBe(250);
    expect(durationMs("30s")).toBe(30_000);
    expect(durationMs("2m")).toBe(120_000);
    expect(durationMs("1h")).toBe(3_600_000);
    expect(durationMs("1.5s")).toBe(1500);
    expect(durationMs(1500)).toBe(1500);
  });
});
