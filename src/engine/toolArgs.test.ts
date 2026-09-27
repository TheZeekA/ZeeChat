import { createToolCallAccumulator } from "./toolArgs";

test("accumulates fragments by index and parses at finish", () => {
  const a = createToolCallAccumulator();
  a.push({ index: 0, id: "c1", name: "web_search", argsDelta: '{"que' });
  a.push({ index: 0, argsDelta: 'ry":"rust"}' });
  expect(a.finish()).toEqual([{ id: "c1", name: "web_search", args: { query: "rust" } }]);
});

test("invalid final json yields {} plus parseError", () => {
  const a = createToolCallAccumulator();
  a.push({ index: 0, id: "c1", name: "x", argsDelta: '{"a":' });
  expect(a.finish()[0]).toMatchObject({ args: {}, parseError: expect.any(String) });
});

test("empty args string parses as {}", () => {
  const a = createToolCallAccumulator();
  a.push({ index: 0, id: "c", name: "now", argsDelta: "" });
  expect(a.finish()[0].args).toEqual({});
});

test("multiple parallel calls keep order by index and get ids when missing", () => {
  const a = createToolCallAccumulator();
  a.push({ index: 1, name: "b", argsDelta: "{}" });
  a.push({ index: 0, name: "a", argsDelta: "{}" });
  const out = a.finish();
  expect(out.map((c) => c.name)).toEqual(["a", "b"]);
  expect(out[0].id).toMatch(/^call_/);
  expect(out[0].id).not.toBe(out[1].id);
});

test("calls without index are keyed by id", () => {
  const a = createToolCallAccumulator();
  a.push({ id: "x", name: "a", argsDelta: '{"k":' });
  a.push({ id: "x", argsDelta: "1}" });
  expect(a.finish()).toEqual([{ id: "x", name: "a", args: { k: 1 } }]);
});
