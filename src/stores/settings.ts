import { create } from "zustand";
import { db, toAppError } from "../engine/ipc";
import { DEFAULT_SETTINGS, mergeSettings, normalizeSettings, type SettingsPatch } from "../engine/settingsDefaults";
import type { Settings } from "../engine/types";

interface SettingsState {
  settings: Settings;
  loaded: boolean;
  /** A load/save failure the user should know about (the in-memory value may not be on disk). */
  error?: string;
  load(): Promise<void>;
  update(patch: SettingsPatch): Promise<void>;
  clearError(): void;
}

export const useSettings = create<SettingsState>((set, get) => ({
  settings: structuredClone(DEFAULT_SETTINGS),
  loaded: false,

  async load() {
    try {
      const stored = await db.getSettings();
      set({ settings: normalizeSettings(stored), loaded: true, error: undefined });
    } catch (e) {
      console.error("Failed to load settings", e);
      set({ loaded: true, error: `Settings couldn't be loaded: ${toAppError(e).message}` });
    }
  },

  async update(patch) {
    const next = mergeSettings(get().settings, patch);
    set({ settings: next });
    try {
      await db.setSettings(next);
      set({ error: undefined });
    } catch (e) {
      console.error("Failed to persist settings", e);
      set({ error: `Settings couldn't be saved: ${toAppError(e).message}` });
    }
  },

  clearError() {
    set({ error: undefined });
  },
}));
