import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export function Row({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="flex items-start justify-between gap-6 border-b border-line py-4 last:border-0">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="block text-sm font-medium text-primary">
          {label}
        </label>
        {hint && <p className="mt-0.5 text-xs text-secondary">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export function Section({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="mb-6">
      {title && <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-tertiary">{title}</h3>}
      <div>{children}</div>
    </section>
  );
}

export const inputClass =
  "selectable h-9 rounded-lg border border-line-strong bg-main px-3 text-sm text-primary outline-none focus:ring-2 focus:ring-line-strong placeholder:text-tertiary";

export function Select({ className, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(inputClass, "pr-8", className)} {...rest} />;
}

export function Input({ className, ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(inputClass, className)} {...rest} />;
}
