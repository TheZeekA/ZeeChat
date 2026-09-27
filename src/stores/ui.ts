import { create } from "zustand";

export type SettingsTab = "general" | "providers" | "tools" | "mcp" | "data";

interface UiState {
  sidebarOpen: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  searchOpen: boolean;
  toggleSidebar(): void;
  setSidebar(open: boolean): void;
  openSettings(tab?: SettingsTab): void;
  closeSettings(): void;
  setSearchOpen(open: boolean): void;
}

function readSidebarPref(): boolean {
  try {
    return localStorage.getItem("zeechat.sidebar") !== "closed";
  } catch {
    return true;
  }
}

export const useUi = create<UiState>((set, get) => ({
  sidebarOpen: readSidebarPref(),
  settingsOpen: false,
  settingsTab: "general",
  searchOpen: false,

  toggleSidebar() {
    get().setSidebar(!get().sidebarOpen);
  },
  setSidebar(open) {
    set({ sidebarOpen: open });
    try {
      localStorage.setItem("zeechat.sidebar", open ? "open" : "closed");
    } catch {
      // ignore
    }
  },
  openSettings(tab) {
    set({ settingsOpen: true, settingsTab: tab ?? get().settingsTab });
  },
  closeSettings() {
    set({ settingsOpen: false });
  },
  setSearchOpen(open) {
    set({ searchOpen: open });
  },
}));
