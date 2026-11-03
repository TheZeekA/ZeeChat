import { evaluate, calculatorTool } from "./calculator";

test.each([
  ["2+3*4", "14"],
  ["(1+2)^2", "9"],
  ["sqrt(16)", "4"],
  ["-3 + 5", "2"],
  ["10 / 4", "2.5"],
  ["2 ^ 3 ^ 2", "512"],
  ["10 % 3", "1"],
  ["abs(-2.5)", "2.5"],
  ["round(2.567 * 100) / 100", "2.57"],
  ["pi * 2", "6.28318530718"],
  ["e", "2.71828182846"],
  ["log(100)", "2"],
  ["ln(e)", "1"],
  ["1e3 + 1", "1001"],
  ["2 * -3", "-6"],
])("evaluates %s → %s", (expr, want) => {
  expect(evaluate(expr)).toBe(want);
});

test.each([
  ["2 / 0", "division by zero"],
  ["1 +", "unexpected end"],
  ["alert(1)", "unknown function"],
  ["foo + 1", "unknown identifier"],
  ["(1 + 2", "expected )"],
  ["", "empty expression"],
])("rejects %s", (expr, fragment) => {
  expect(() => evaluate(expr)).toThrow(fragment);
});

test("deeply nested expressions are rejected instead of overflowing the stack", () => {
  const expr = "(".repeat(500) + "1" + ")".repeat(500);
  expect(() => evaluate(expr)).toThrow(/deeply nested/);
});

test("tool run wraps errors as strings", async () => {
  const ctx = { settings: {} as never };
  expect(await calculatorTool.run({ expression: "6*7" }, ctx)).toBe("42");
  expect(await calculatorTool.run({ expression: "2/0" }, ctx)).toMatch(/^Error: .*division by zero/);
  expect(calculatorTool.definition.name).toBe("calculator");
});
