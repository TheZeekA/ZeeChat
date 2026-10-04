import { create } from "zustand";

export type SettingsTab = "general" | "providers" | "models" | "tools" | "mcp" | "knowledge" | "data" | "about";

interface UiState {
  sidebarOpen: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  searchOpen: boolean;
  /** Model whose settings dialog is open (from the ModelPicker). */
  modelSettings: { providerId: string; modelId: string } | null;
  chatSettingsOpen: boolean;
  toggleSidebar(): void;
  setSidebar(open: boolean): void;
  openSettings(tab?: SettingsTab): void;
  closeSettings(): void;
  setSearchOpen(open: boolean): void;
  openModelSettings(providerId: string, modelId: string): void;
  closeModelSettings(): void;
  setChatSettingsOpen(open: boolean): void;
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
  modelSettings: null,
  chatSettingsOpen: false,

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
  openModelSettings(providerId, modelId) {
    set({ modelSettings: { providerId, modelId } });
  },
  closeModelSettings() {
    set({ modelSettings: null });
  },
  setChatSettingsOpen(open) {
    set({ chatSettingsOpen: open });
  },
}));
