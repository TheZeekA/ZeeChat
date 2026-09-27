import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn";

type Variant = "ghost" | "primary" | "secondary" | "danger" | "icon";
type Size = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

const base =
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-colors select-none " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong disabled:opacity-40 disabled:cursor-not-allowed";

const variants: Record<Variant, string> = {
  ghost: "text-primary hover:bg-hover",
  primary: "bg-accent text-accent-fg hover:opacity-90",
  secondary: "border border-line-strong text-primary hover:bg-hover",
  danger: "bg-danger text-white hover:opacity-90",
  icon: "text-secondary hover:text-primary hover:bg-hover rounded-lg",
};

const sizes: Record<Size, string> = {
  sm: "h-8 px-2.5 text-sm",
  md: "h-9 px-3.5 text-sm",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = "ghost", size = "md", type = "button", ...rest },
  ref,
) {
  const iconSize = variant === "icon" ? (size === "sm" ? "h-8 w-8 px-0" : "h-9 w-9 px-0") : sizes[size];
  return <button ref={ref} type={type} className={cn(base, variants[variant], iconSize, className)} {...rest} />;
});
