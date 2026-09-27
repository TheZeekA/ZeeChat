// ZeeChat "Signal Bloom" brand mark and wordmark, drawn from assets/logo (kept in sync by hand).

import { cn } from "../../lib/cn";

export const BRAND = {
  scarlet: "#FF1744",
  deepScarlet: "#D50032",
  ink: "#141519",
  cloud: "#F4F4F6",
  tagline: "Your models. One conversation.",
};

export interface BrandMarkProps {
  size?: number;
  /** "scarlet" (default) or "white" for very low-contrast grounds. */
  variant?: "scarlet" | "white";
  className?: string;
  title?: string;
}

/** The symmetrical Signal Bloom mark: outer silhouette + four short diagonal strokes, open centre. */
export function BrandMark({ size = 24, variant = "scarlet", className, title = "ZeeChat" }: BrandMarkProps) {
  const stroke = variant === "white" ? "#FFFFFF" : BRAND.scarlet;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 160 160"
      role="img"
      aria-label={title}
      className={cn("shrink-0", className)}
      fill="none"
      stroke={stroke}
      strokeWidth={12}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M80 22c19 0 31 15 31 31 16-1 31 11 31 30s-14 31-31 31c0 17-13 30-31 30s-31-13-31-30c-17 0-31-13-31-31s15-31 31-30c0-17 12-31 31-31Z" />
      <path d="M52 55L69 72M91 94L108 111M108 54L91 71.3M69 93.7L52 111" />
    </svg>
  );
}

export interface WordmarkProps {
  /** Height in px of the lockup; width follows. */
  height?: number;
  className?: string;
}

/** Horizontal lockup: mark + "Zee" (ink/white by theme) + "Chat" (scarlet), 0.13em gap after Zee. */
export function BrandLockup({ height = 40, className }: WordmarkProps) {
  const fontSize = height * 0.78;
  return (
    <div className={cn("flex items-center", className)} style={{ gap: height * 0.3 }} aria-label="ZeeChat">
      <BrandMark size={height} title="ZeeChat mark" />
      <span className="select-none whitespace-nowrap font-bold leading-none tracking-tight" style={{ fontSize }}>
        <span className="text-primary" style={{ marginRight: "0.13em" }}>
          Zee
        </span>
        <span style={{ color: BRAND.scarlet }}>Chat</span>
      </span>
    </div>
  );
}
