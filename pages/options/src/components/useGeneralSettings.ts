import { useCallback, useEffect, useState } from 'react';
import { type GeneralSettingsConfig, generalSettingsStore, DEFAULT_GENERAL_SETTINGS } from '@extension/storage';

/**
 * The general settings, kept in step with storage: a change made in one section (or the side panel) shows in every
 * other. `update` writes one key optimistically; `updateMany` writes several at once (used by Reset to defaults).
 */
export function useGeneralSettings() {
  const [settings, setSettings] = useState<GeneralSettingsConfig>(DEFAULT_GENERAL_SETTINGS);

  useEffect(() => {
    const read = () => void generalSettingsStore.getSettings().then(setSettings);
    read();
    return generalSettingsStore.subscribe(read);
  }, []);

  const updateMany = useCallback(async (changes: Partial<GeneralSettingsConfig>) => {
    setSettings(prev => ({ ...prev, ...changes }));
    await generalSettingsStore.updateSettings(changes);
  }, []);

  const update = useCallback(
    <K extends keyof GeneralSettingsConfig>(key: K, value: GeneralSettingsConfig[K]) =>
      updateMany({ [key]: value } as Partial<GeneralSettingsConfig>),
    [updateMany],
  );

  return { settings, setSettings, update, updateMany };
}
