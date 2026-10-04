import { ORPHAN_CLOSE_WINDOW, createThinkSplitter } from "./think";

test("splits think tags across deltas", () => {
  const s = createThinkSplitter();
  expect(s.push("Hi <thi")).toEqual([{ kind: "text", text: "Hi " }]);
  expect(s.push("nk>plan</th")).toEqual([{ kind: "reasoning", text: "plan" }]);
  expect(s.push("ink>done")).toEqual([{ kind: "text", text: "done" }]);
});

test("text without tags passes through and flush releases pending", () => {
  const s = createThinkSplitter();
  expect(s.push("a<th")).toEqual([{ kind: "text", text: "a" }]);
  expect(s.flush()).toEqual([{ kind: "text", text: "<th" }]);
});

test("a whole tagged block in one delta and text after it", () => {
  const s = createThinkSplitter();
  expect(s.push("<think>x y</think>answer")).toEqual([
    { kind: "reasoning", text: "x y" },
    { kind: "text", text: "answer" },
  ]);
});

test("unterminated think block flushes as reasoning", () => {
  const s = createThinkSplitter();
  expect(s.push("<think>still going")).toEqual([{ kind: "reasoning", text: "still going" }]);
  expect(s.flush()).toEqual([]);
});

describe("orphan </think> (template pre-injected <think>)", () => {
  test("everything before an early </think> is reasoning", () => {
    const s = createThinkSplitter();
    expect(s.push("Let me think. ")).toEqual([{ kind: "text", text: "Let me think. " }]);
    expect(s.push("Step two.</thi")).toEqual([{ kind: "text", text: "Step two." }]);
    expect(s.push("nk>\n\nThe answer is 4.")).toEqual([
      { kind: "retro", text: "" },
      { kind: "text", text: "\n\nThe answer is 4." },
    ]);
  });

  test("orphan close in the very first delta needs no retro marker", () => {
    const s = createThinkSplitter();
    expect(s.push("plan</think>answer")).toEqual([
      { kind: "reasoning", text: "plan" },
      { kind: "text", text: "answer" },
    ]);
  });

  test("only the first orphan counts; later tags are plain text", () => {
    const s = createThinkSplitter();
    s.push("a</think>b");
    expect(s.push(" and </think> c")).toEqual([{ kind: "text", text: " and </think> c" }]);
  });

  test("no false positive for normal text", () => {
    const s = createThinkSplitter();
    const out = [...s.push("Hello! Here is a normal answer with < and > signs and </b> tags."), ...s.flush()];
    expect(out).toEqual([{ kind: "text", text: "Hello! Here is a normal answer with < and > signs and </b> tags." }]);
  });

  test("a </think> inside inline code or a code fence is text", () => {
    const s = createThinkSplitter();
    expect(s.push("Close it with `</think>` like so.")).toEqual([{ kind: "text", text: "Close it with `</think>` like so." }]);
    const f = createThinkSplitter();
    const out = [...f.push("```xml\n<x/>\n</think>\n```\ndone"), ...f.flush()];
    expect(out.every((seg) => seg.kind === "text")).toBe(true);
    expect(out.map((seg) => seg.text).join("")).toBe("```xml\n<x/>\n</think>\n```\ndone");
  });

  test("a </think> after a normal <think> block is handled as before", () => {
    const s = createThinkSplitter();
    expect(s.push("<think>x</think>y</think>z")).toEqual([
      { kind: "reasoning", text: "x" },
      { kind: "text", text: "y</think>z" },
    ]);
  });

  test("a </think> far into the stream is text", () => {
    const s = createThinkSplitter();
    const long = "word ".repeat(ORPHAN_CLOSE_WINDOW / 5 + 10);
    s.push(long);
    expect(s.push("</think>tail")).toEqual([{ kind: "text", text: "</think>tail" }]);
  });
});
