import { useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface TooltipProps {
  label: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom";
  /** Horizontal anchoring: centred (default) or right-aligned with the trigger (near the right edge). */
  align?: "center" | "end";
  className?: string;
}

/** Simple CSS tooltip; appears on hover/focus after a short delay. */
export function Tooltip({ label, children, side = "top", align = "center", className }: TooltipProps) {
  const [show, setShow] = useState(false);
  return (
    <span
      className={cn("relative inline-flex", className)}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
      onFocus={() => setShow(true)}
      onBlur={() => setShow(false)}
    >
      {children}
      {show && (
        <span
          role="tooltip"
          className={cn(
            "fade-in pointer-events-none absolute z-50 whitespace-nowrap rounded-md bg-black px-2 py-1 text-xs text-white shadow dark:bg-white dark:text-black",
            align === "end" ? "right-0" : "left-1/2 -translate-x-1/2",
            side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
          {label}
        </span>
      )}
    </span>
  );
}
