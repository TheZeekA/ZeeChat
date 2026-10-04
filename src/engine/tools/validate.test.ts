import { validateArgs } from "./validate";

const schema = {
  type: "object",
  properties: {
    query: { type: "string" },
    count: { type: "integer" },
    ratio: { type: "number" },
    unit: { type: "string", enum: ["c", "f"] },
    tags: { type: "array", items: { type: "string" } },
    opts: {
      type: "object",
      properties: { deep: { type: "boolean" } },
      required: ["deep"],
      additionalProperties: false,
    },
  },
  required: ["query"],
};

test("valid arguments pass", () => {
  expect(validateArgs(schema, { query: "x", count: 2, ratio: 0.5, unit: "c", tags: ["a"], opts: { deep: true } })).toEqual([]);
  expect(validateArgs(schema, { query: "x", extra: 1 })).toEqual([]); // additionalProperties not false at top level
});

test("reports missing required, wrong types, integers, enums, items and nested objects", () => {
  expect(validateArgs(schema, {})).toEqual(['arguments: missing required property "query"']);
  expect(validateArgs(schema, { query: 3 })).toEqual(["arguments.query: expected string, got number 3"]);
  expect(validateArgs(schema, { query: "x", count: 1.5 })).toEqual(["arguments.count: expected integer, got number 1.5"]);
  expect(validateArgs(schema, { query: "x", ratio: "1" })).toEqual(['arguments.ratio: expected number, got string "1"']);
  expect(validateArgs(schema, { query: "x", unit: "k" })).toEqual(['arguments.unit: must be one of "c", "f" (got "k")']);
  expect(validateArgs(schema, { query: "x", tags: ["a", 2] })).toEqual(["arguments.tags[1]: expected string, got number 2"]);
  expect(validateArgs(schema, { query: "x", opts: { deeper: 1 } })).toEqual([
    'arguments.opts: missing required property "deep"',
    'arguments.opts: unexpected property "deeper" (allowed: deep)',
  ]);
});

test("type unions, null and unknown keywords", () => {
  const s = { type: "object", properties: { v: { type: ["string", "null"] }, w: { anyOf: [{ type: "string" }] } } };
  expect(validateArgs(s, { v: null, w: 5 })).toEqual([]);
  expect(validateArgs(s, { v: 1 })).toEqual(["arguments.v: expected string or null, got number 1"]);
  expect(validateArgs({ type: "object" }, [])).toEqual(["arguments: expected object, got array []"]);
  expect(validateArgs(undefined, { a: 1 })).toEqual([]);
});
