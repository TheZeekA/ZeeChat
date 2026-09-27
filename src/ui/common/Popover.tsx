// Lightweight popover/menu anchored to a trigger. Closes on outside click and Escape.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";

export interface PopoverProps {
  open: boolean;
  onClose(): void;
  anchor: HTMLElement | null;
  children: ReactNode;
  align?: "start" | "end";
  side?: "bottom" | "top";
  className?: string;
  role?: string;
  ariaLabel?: string;
}

export function Popover({ open, onClose, anchor, children, align = "start", side = "bottom", className, role = "dialog", ariaLabel }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number }>({ top: 0, left: 0, maxHeight: 400 });

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const compute = () => {
      const r = anchor.getBoundingClientRect();
      const el = ref.current;
      const w = el?.offsetWidth ?? 240;
      const h = el?.offsetHeight ?? 200;
      const gap = 6;
      let left = align === "start" ? r.left : r.right - w;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      let top = side === "bottom" ? r.bottom + gap : r.top - h - gap;
      if (side === "bottom" && top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - gap);
      if (top < 8) top = 8;
      const maxHeight = Math.max(120, window.innerHeight - top - 12);
      setPos({ top, left, maxHeight });
    };
    compute();
    const raf = requestAnimationFrame(compute);
    window.addEventListener("resize", compute);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", compute);
    };
  }, [open, anchor, align, side, children]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose, anchor]);

  if (!open) return null;
  return createPortal(
    <div
      ref={ref}
      role={role}
      aria-label={ariaLabel}
      className={cn(
        "fade-in fixed z-50 min-w-[180px] overflow-auto rounded-xl border border-line bg-elevated p-1.5 text-sm shadow-[var(--shadow)]",
        className,
      )}
      style={{ top: pos.top, left: pos.left, maxHeight: pos.maxHeight }}
    >
      {children}
    </div>,
    document.body,
  );
}

export interface MenuItemProps {
  onSelect(): void;
  children: ReactNode;
  danger?: boolean;
  icon?: ReactNode;
  disabled?: boolean;
}

export function MenuItem({ onSelect, children, danger, icon, disabled }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
        danger ? "text-danger hover:bg-hover" : "text-primary hover:bg-hover",
        disabled && "opacity-40 cursor-not-allowed",
      )}
    >
      {icon && <span className="flex h-4 w-4 items-center justify-center [&>svg]:h-4 [&>svg]:w-4">{icon}</span>}
      <span className="flex-1">{children}</span>
    </button>
  );
}
