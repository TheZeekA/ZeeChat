import { cn } from "./cn";

test("cn joins truthy classes", () => {
  expect(cn("a", false && "b", undefined, "c")).toBe("a c");
});

test("cn resolves conflicting tailwind utilities, last one wins", () => {
  expect(cn("max-w-lg p-2", "max-w-[760px]")).toBe("p-2 max-w-[760px]");
  expect(cn("text-secondary", "text-primary")).toBe("text-primary");
});
