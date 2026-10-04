import { createToolCallAccumulator } from "./toolArgs";

test("accumulates fragments by index and parses at finish", () => {
  const a = createToolCallAccumulator();
  a.push({ index: 0, id: "c1", name: "web_search", argsDelta: '{"que' });
  a.push({ index: 0, argsDelta: 'ry":"rust"}' });
  expect(a.finish()).toEqual([{ id: "c1", name: "web_search", args: { query: "rust" } }]);
});

test("a provider thought signature is carried to the completed call", () => {
  const acc = createToolCallAccumulator();
  acc.push({ index: 0, id: "g0", name: "web_search", argsDelta: '{"q":"x"}', signature: "sigA" });
  acc.push({ index: 1, id: "g1", name: "web_search", argsDelta: "{}" });
  const [a, b] = acc.finish();
  expect(a.signature).toBe("sigA");
  expect(b.signature).toBeUndefined();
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

describe("lenient JSON repair", () => {
  const parse = (raw: string) => {
    const a = createToolCallAccumulator();
    a.push({ index: 0, id: "c", name: "t", argsDelta: raw });
    return a.finish()[0];
  };

  test("strict JSON is not marked repaired", () => {
    expect(parse('{"a":1}')).toEqual({ id: "c", name: "t", args: { a: 1 } });
  });

  test.each([
    ['```json\n{"q": "rust"}\n```', { q: "rust" }],
    ['```\n{"q": "rust"}\n```', { q: "rust" }],
    ['{"q": "rust", "n": [1, 2,],}', { q: "rust", n: [1, 2] }],
    ["{'q': 'rust lang', 'n': 2}", { q: "rust lang", n: 2 }],
    ["{'q': 'say \"hi\"'}", { q: 'say "hi"' }],
    ["{'q': 'it\\'s'}", { q: "it's" }],
    ["{q: 'x', limit: 3}", { q: "x", limit: 3 }],
    ['{"a": True, "b": False, "c": None}', { a: true, b: false, c: null }],
    ['{"text": "line1\nline2"}', { text: "line1\nline2" }],
    ['"{\\"q\\": \\"x\\"}"', { q: "x" }],
  ])("repairs %s", (raw, expected) => {
    expect(parse(raw)).toEqual({ id: "c", name: "t", args: expected, repaired: true });
  });

  test("strings are left alone (no Python literal / key rewriting inside them)", () => {
    expect(parse("{'q': 'True: None, x,]'}").args).toEqual({ q: "True: None, x,]" });
  });

  test("hopeless input still reports a parse error", () => {
    expect(parse("{'q': ").parseError).toMatch(/not valid JSON/);
    expect(parse("[1, 2]").parseError).toBe("the arguments are not a JSON object");
  });
});
