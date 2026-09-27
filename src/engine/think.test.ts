import { createThinkSplitter } from "./think";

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
