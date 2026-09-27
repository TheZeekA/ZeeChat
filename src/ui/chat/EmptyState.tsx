import type { ReactNode } from "react";
import { BRAND, BrandLockup } from "../common/Brand";

export interface EmptyStateProps {
  composer: ReactNode;
  suggestions?: string[];
  onSuggestion?(text: string): void;
}

export const DEFAULT_SUGGESTIONS = [
  "Summarize the latest news about AI",
  "Explain quantum computing simply",
  "Write a Python script to rename files",
  "Plan a 3-day trip to Tokyo",
];

export function EmptyState({ composer, suggestions = DEFAULT_SUGGESTIONS, onSuggestion }: EmptyStateProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-4 pb-16">
      <div className="mb-3 flex flex-col items-center gap-2">
        <BrandLockup height={52} />
        <p className="text-sm text-tertiary">{BRAND.tagline}</p>
      </div>
      <h1 className="mb-6 text-center text-[1.75rem] font-semibold text-primary">What can I help with?</h1>
      <div className="w-full max-w-3xl">{composer}</div>
      {onSuggestion && (
        <div className="mt-4 flex max-w-3xl flex-wrap justify-center gap-2">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => onSuggestion(s)}
              className="rounded-full border border-line px-3.5 py-1.5 text-sm text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
