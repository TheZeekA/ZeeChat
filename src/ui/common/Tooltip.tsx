import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";

export interface TooltipProps {
  label: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom";
  /** Horizontal anchoring: centred (default) or right-aligned with the trigger (near the right edge). */
  align?: "center" | "end";
  className?: string;
}

/** Gap between trigger and tooltip, and the minimum distance kept from the window edges. */
const GAP = 6;
const EDGE = 8;

/**
 * Where the tooltip goes, in viewport pixels: beside the trigger on `side` (flipped when there's no room),
 * anchored per `align`, then nudged to stay fully inside the window.
 */
export function placeTooltip(
  trigger: Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width">,
  tip: { width: number; height: number },
  view: { width: number; height: number },
  side: "top" | "bottom",
  align: "center" | "end",
): { left: number; top: number } {
  let top = side === "top" ? trigger.top - GAP - tip.height : trigger.bottom + GAP;
  if (side === "top" && top < EDGE) top = trigger.bottom + GAP;
  else if (side === "bottom" && top + tip.height > view.height - EDGE) top = trigger.top - GAP - tip.height;
  let left = align === "end" ? trigger.right - tip.width : trigger.left + trigger.width / 2 - tip.width / 2;
  left = Math.min(Math.max(left, EDGE), Math.max(EDGE, view.width - EDGE - tip.width));
  return { left, top: Math.max(EDGE, top) };
}

/**
 * Tooltip shown on hover/focus. Rendered in a portal with fixed positioning so containers that clip their
 * content (the sidebar, scroll areas, dialogs) can't cut it off, and kept inside the window.
 */
export function Tooltip({ label, children, side = "top", align = "center", className }: TooltipProps) {
  const [show, setShow] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();

  useLayoutEffect(() => {
    if (!show || !anchor.current || !tipRef.current) {
      setPos(undefined);
      return;
    }
    const tip = tipRef.current.getBoundingClientRect();
    setPos(placeTooltip(anchor.current.getBoundingClientRect(), tip, { width: window.innerWidth, height: window.innerHeight }, side, align));
  }, [show, side, align, label]);

  // Hidden until measured so it never flashes at the wrong spot.
  const style: CSSProperties = pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" };

  return (
    <span
      ref={anchor}
      className={cn("relative inline-flex", className)}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
      onFocus={() => setShow(true)}
      onBlur={() => setShow(false)}
    >
      {children}
      {show &&
        createPortal(
          <span
            ref={tipRef}
            role="tooltip"
            style={style}
            className="fade-in pointer-events-none fixed z-[60] whitespace-nowrap rounded-md bg-black px-2 py-1 text-xs text-white shadow dark:bg-white dark:text-black"
          >
            {label}
          </span>,
          document.body,
        )}
    </span>
  );
}
