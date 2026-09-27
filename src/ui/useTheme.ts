import { useEffect } from "react";
import { useSettings } from "../stores/settings";

async function syncWindowTheme(dark: boolean) {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(dark ? "dark" : "light");
  } catch {
    // not running inside Tauri (tests) or unsupported
  }
}

/** Applies the `.dark` class to <html> (and the native title bar) according to settings.theme and the OS preference. */
export function useTheme() {
  const theme = useSettings((s) => s.settings.theme);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && !!mq?.matches);
      document.documentElement.classList.toggle("dark", dark);
      void syncWindowTheme(dark);
    };
    apply();
    mq?.addEventListener?.("change", apply);
    return () => mq?.removeEventListener?.("change", apply);
  }, [theme]);
}

export function isDarkMode(): boolean {
  return document.documentElement.classList.contains("dark");
}
