import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

/**
 * Where search_web searches. `browser` (the default) asks Chrome to search with the user's own default engine, as they
 * would themselves. `built-in` opens search engines in the agent's tab, DuckDuckGo first, moving past a bot check to the
 * next; it is also the fallback whenever the user's engine shows a bot check or cannot search.
 * The rest are search services the user has a key for; they return results as data (no results page, no captcha), and
 * the query goes to that company. Any failure of a service falls back to `built-in`.
 */
export type SearchProvider = 'built-in' | 'browser' | 'brave' | 'tavily' | 'exa';

export interface SearchSettingsConfig {
  provider: SearchProvider;
  keys: { brave: string; tavily: string; exa: string };
}

export const DEFAULT_SEARCH_SETTINGS: SearchSettingsConfig = {
  provider: 'browser',
  keys: { brave: '', tavily: '', exa: '' },
};

const storage = createStorage<SearchSettingsConfig>('search-settings', DEFAULT_SEARCH_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

export type SearchSettingsStorage = BaseStorage<SearchSettingsConfig> & {
  getSettings: () => Promise<SearchSettingsConfig>;
  updateSettings: (settings: Partial<SearchSettingsConfig>) => Promise<void>;
};

export const searchSettingsStore: SearchSettingsStorage = {
  ...storage,
  async getSettings() {
    const saved = await storage.get();
    return { ...DEFAULT_SEARCH_SETTINGS, ...saved, keys: { ...DEFAULT_SEARCH_SETTINGS.keys, ...saved?.keys } };
  },
  async updateSettings(settings) {
    const current = await this.getSettings();
    await storage.set({ ...current, ...settings, keys: { ...current.keys, ...settings.keys } });
  },
};
