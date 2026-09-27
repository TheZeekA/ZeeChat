import { createNdjsonParser } from "./ndjson";

const enc = (s: string) => new TextEncoder().encode(s);

test("yields objects per line across chunk boundaries", () => {
  const p = createNdjsonParser();
  expect(p.push(enc('{"a":1}\n{"b":'))).toEqual([{ a: 1 }]);
  expect(p.push(enc("2}\n"))).toEqual([{ b: 2 }]);
  expect(p.flush()).toEqual([]);
});

test("flush parses a final line without newline and skips blanks and garbage", () => {
  const p = createNdjsonParser();
  expect(p.push(enc("\n\nnot json\n{\"c\":3}"))).toEqual([]);
  expect(p.flush()).toEqual([{ c: 3 }]);
});
