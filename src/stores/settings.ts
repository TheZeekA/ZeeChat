import { create } from "zustand";
import { db } from "../engine/ipc";
import { DEFAULT_SETTINGS, mergeSettings, normalizeSettings, type SettingsPatch } from "../engine/settingsDefaults";
import type { Settings } from "../engine/types";

interface SettingsState {
  settings: Settings;
  loaded: boolean;
  load(): Promise<void>;
  update(patch: SettingsPatch): Promise<void>;
}

export const useSettings = create<SettingsState>((set, get) => ({
  settings: structuredClone(DEFAULT_SETTINGS),
  loaded: false,

  async load() {
    try {
      const stored = await db.getSettings();
      set({ settings: normalizeSettings(stored), loaded: true });
    } catch (e) {
      console.error("Failed to load settings", e);
      set({ loaded: true });
    }
  },

  async update(patch) {
    const next = mergeSettings(get().settings, patch);
    set({ settings: next });
    try {
      await db.setSettings(next);
    } catch (e) {
      console.error("Failed to persist settings", e);
    }
  },
}));
