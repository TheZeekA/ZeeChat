import { createSseParser } from "./sse";

const enc = (s: string) => new TextEncoder().encode(s);

test("parses single and multi-line data", () => {
  const p = createSseParser();
  expect(p.push(enc("data: a\n\nevent: x\ndata: b\ndata: c\n\n"))).toEqual([
    { data: "a" },
    { event: "x", data: "b\nc" },
  ]);
});

test("message split across chunks and CRLF", () => {
  const p = createSseParser();
  expect(p.push(enc("data: hel"))).toEqual([]);
  expect(p.push(enc("lo\r\n\r\n"))).toEqual([{ data: "hello" }]);
});

test("ignores comments and splits multibyte utf8", () => {
  const p = createSseParser();
  const bytes = enc(": ping\ndata: é\n\n");
  // 'é' is two bytes; split in the middle of it
  const cut = bytes.length - 3;
  expect([...p.push(bytes.slice(0, cut)), ...p.push(bytes.slice(cut))]).toEqual([{ data: "é" }]);
});

test("data without a space after the colon and flush of a trailing message", () => {
  const p = createSseParser();
  expect(p.push(enc("data:{\"a\":1}\n\ndata: tail"))).toEqual([{ data: '{"a":1}' }]);
  expect(p.flush()).toEqual([{ data: "tail" }]);
  expect(p.flush()).toEqual([]);
});
