import { fireEvent, render, screen } from "@testing-library/react";
import { placeTooltip, Tooltip } from "./Tooltip";

const view = { width: 1000, height: 800 };
const rect = (left: number, top: number, width = 40, height = 40) => ({ left, top, right: left + width, bottom: top + height, width });

test("centres below the trigger", () => {
  expect(placeTooltip(rect(480, 100), { width: 100, height: 24 }, view, "bottom", "center")).toEqual({ left: 450, top: 146 });
});

test("is pushed inside the window instead of being cut off at an edge", () => {
  // Trigger near the right edge (like the sidebar's New chat button against the main pane, or the window edge).
  expect(placeTooltip(rect(950, 100), { width: 140, height: 24 }, view, "bottom", "center").left).toBe(1000 - 8 - 140);
  expect(placeTooltip(rect(0, 100), { width: 140, height: 24 }, view, "bottom", "center").left).toBe(8);
});

test("flips to the other side when there's no room", () => {
  expect(placeTooltip(rect(480, 2), { width: 100, height: 24 }, view, "top", "center").top).toBe(48);
  expect(placeTooltip(rect(480, 770, 40, 28), { width: 100, height: 24 }, view, "bottom", "center").top).toBe(770 - 6 - 24);
});

test("align end lines up with the trigger's right edge", () => {
  expect(placeTooltip(rect(500, 100), { width: 100, height: 24 }, view, "top", "end").left).toBe(440);
});

test("renders in a portal outside clipping containers", () => {
  render(
    <div data-testid="clip" style={{ overflow: "hidden" }}>
      <Tooltip label="New chat  Ctrl+N" side="bottom">
        <button type="button">new</button>
      </Tooltip>
    </div>,
  );
  fireEvent.mouseEnter(screen.getByRole("button").parentElement!);
  const tip = screen.getByRole("tooltip");
  expect(tip).toHaveTextContent("New chat Ctrl+N");
  expect(screen.getByTestId("clip").contains(tip)).toBe(false);
  fireEvent.mouseLeave(screen.getByRole("button").parentElement!);
  expect(screen.queryByRole("tooltip")).toBeNull();
});
