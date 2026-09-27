import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge about the custom colour tokens declared in index.css.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      color: [
        "main", "sidebar", "elevated", "user", "hover", "active", "code", "code-header",
        "primary", "secondary", "tertiary", "line", "line-strong", "accent", "accent-fg", "danger", "link", "backdrop",
      ],
    },
  },
});

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
