import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

/** The colour themes the side panel, the options page and the on-page overlay share. */
export type AppearanceTheme = 'lamplight' | 'violet' | 'ember' | 'dusk' | 'graphite';
export type ColorScheme = 'dark' | 'light' | 'system';
export type TextSize = 'sm' | 'md' | 'lg';
/** How a task runs: one tab, chosen per task, split across tabs, or researched with sources. */
export type TaskMode = 'normal' | 'auto' | 'swarm' | 'research';

export interface AppearanceSettingsConfig {
  theme: AppearanceTheme;
  scheme: ColorScheme;
  textSize: TextSize;
  /** Ambient motion (the lamp, the working light, answers fading in). The system's reduced-motion setting also stops it. */
  animations: boolean;
  /** The mode a new chat starts in. */
  defaultMode: TaskMode;
}

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettingsConfig = {
  theme: 'lamplight',
  scheme: 'system',
  textSize: 'md',
  animations: true,
  defaultMode: 'auto',
};

/** Primary and secondary colour of each theme as RGB triplets, for the on-page overlay (which cannot read the CSS). */
export const THEME_RGB: Record<AppearanceTheme, { primary: [number, number, number]; secondary: [number, number, number] }> = {
  lamplight: { primary: [232, 181, 106], secondary: [244, 210, 156] },
  violet: { primary: [150, 104, 235], secondary: [255, 198, 77] },
  ember: { primary: [240, 163, 94], secondary: [226, 125, 110] },
  dusk: { primary: [232, 143, 168], secondary: [242, 184, 176] },
  graphite: { primary: [214, 208, 199], secondary: [150, 144, 136] },
};

export type AppearanceSettingsStorage = BaseStorage<AppearanceSettingsConfig> & {
  updateSettings: (settings: Partial<AppearanceSettingsConfig>) => Promise<void>;
  getSettings: () => Promise<AppearanceSettingsConfig>;
  resetToDefaults: () => Promise<void>;
};

const storage = createStorage<AppearanceSettingsConfig>('appearance-settings', DEFAULT_APPEARANCE_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

export const appearanceSettingsStore: AppearanceSettingsStorage = {
  ...storage,
  async updateSettings(settings) {
    await storage.set(saved => ({ ...DEFAULT_APPEARANCE_SETTINGS, ...saved, ...settings }));
  },
  async getSettings() {
    const settings = { ...DEFAULT_APPEARANCE_SETTINGS, ...(await storage.get()) };
    // "genie", the gold default up to 1.1.0, is stored with any other choice made then: it reads as the gold of today.
    return settings.theme in THEME_RGB ? settings : { ...settings, theme: DEFAULT_APPEARANCE_SETTINGS.theme };
  },
  async resetToDefaults() {
    await storage.set(DEFAULT_APPEARANCE_SETTINGS);
  },
};
