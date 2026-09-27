import { vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorBoundary } from "./ErrorBoundary";

vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  logs: { write: vi.fn().mockResolvedValue(undefined) },
}));
import { logs } from "../engine/ipc";

function Boom(): never {
  throw new Error("render exploded");
}

test("renders a fallback with the error and reports it to the log", () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(/render exploded/);
  expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
  expect(logs.write).toHaveBeenCalledWith(expect.stringContaining("render exploded"));
  spy.mockRestore();
});
