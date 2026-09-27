import { cn } from "./cn";

test("cn joins truthy classes", () => {
  expect(cn("a", false && "b", undefined, "c")).toBe("a c");
});
