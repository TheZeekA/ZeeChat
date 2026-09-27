import { useEffect } from "react";
import { useSettings } from "../stores/settings";

/** Applies the `.dark` class to <html> according to settings.theme and the OS preference. */
export function useTheme() {
  const theme = useSettings((s) => s.settings.theme);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && !!mq?.matches);
      document.documentElement.classList.toggle("dark", dark);
    };
    apply();
    mq?.addEventListener?.("change", apply);
    return () => mq?.removeEventListener?.("change", apply);
  }, [theme]);
}

export function isDarkMode(): boolean {
  return document.documentElement.classList.contains("dark");
}
