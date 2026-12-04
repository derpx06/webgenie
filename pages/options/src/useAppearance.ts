// Same hook as pages/side-panel/src/hooks/useTheme.ts; the two pages are separate builds with no shared React package.
import { useEffect, useState } from 'react';
import { appearanceSettingsStore, DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettingsConfig } from '@extension/storage';

export type Appearance = AppearanceSettingsConfig & { isDark: boolean };

const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

/** The Appearance settings, live, with the colour scheme resolved ("Match system" follows the OS). */
export const useAppearance = (): Appearance => {
  const [settings, setSettings] = useState<AppearanceSettingsConfig>(DEFAULT_APPEARANCE_SETTINGS);
  const [systemDark, setSystemDark] = useState(() => darkQuery().matches);

  useEffect(() => {
    const read = () => void appearanceSettingsStore.getSettings().then(setSettings);
    read();
    return appearanceSettingsStore.subscribe(read);
  }, []);

  useEffect(() => {
    const query = darkQuery();
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const isDark = settings.scheme === 'system' ? systemDark : settings.scheme === 'dark';
  return { ...settings, isDark };
};

/** Data attributes the design tokens key off; set on each page's root element. */
export const appearanceAttrs = (a: Appearance) => ({
  'data-scheme': a.isDark ? 'dark' : 'light',
  'data-theme': a.theme,
  'data-text': a.textSize,
  'data-motion': a.animations ? 'on' : 'off',
});
