import { useEffect, useState } from 'react';
import { type SearchProvider, type SearchSettingsConfig, searchSettingsStore, DEFAULT_SEARCH_SETTINGS } from '@extension/storage';
import { t } from '@extension/i18n';
import { FiSearch } from 'react-icons/fi';
import { DashboardSection } from './shared/DashboardSection';

const SERVICES: { value: SearchProvider; label: () => string; keyField?: 'brave' | 'tavily' | 'exa'; signup?: string }[] = [
  { value: 'built-in', label: () => t('options_search_builtin') },
  { value: 'browser', label: () => t('options_search_browser') },
  { value: 'brave', label: () => 'Brave Search API', keyField: 'brave', signup: 'https://brave.com/search/api/' },
  { value: 'tavily', label: () => 'Tavily', keyField: 'tavily', signup: 'https://tavily.com/' },
  { value: 'exa', label: () => 'Exa', keyField: 'exa', signup: 'https://exa.ai/' },
];

/**
 * Where the agent searches the web. The built-in search needs nothing; the others are optional. A search service the
 * user has a key for answers with results as data (no captcha), and the browser option uses Chrome's own default engine.
 */
export const WebSearchSettings = ({ isDarkMode = false }: { isDarkMode?: boolean }) => {
  const [settings, setSettings] = useState<SearchSettingsConfig>(DEFAULT_SEARCH_SETTINGS);
  const [note, setNote] = useState('');

  useEffect(() => {
    searchSettingsStore.getSettings().then(setSettings);
  }, []);

  const save = async (next: Partial<SearchSettingsConfig>) => {
    setSettings(prev => ({ ...prev, ...next, keys: { ...prev.keys, ...next.keys } }));
    await searchSettingsStore.updateSettings(next);
  };

  const choose = async (provider: SearchProvider) => {
    setNote('');
    // Chrome's search with the user's own engine needs the optional `search` permission, asked for only now.
    if (provider === 'browser') {
      const granted = await chrome.permissions.request({ permissions: ['search'] }).catch(() => false);
      if (!granted) {
        setNote(t('options_search_permissionDenied'));
        return;
      }
    }
    await save({ provider });
  };

  const current = SERVICES.find(service => service.value === settings.provider) ?? SERVICES[0];
  const field = `w-full rounded-xl border px-3 py-2 font-sans text-[13px] ${isDarkMode ? 'border-white/10 bg-black/20 text-slate-100' : 'border-slate-200 bg-white text-slate-900'}`;
  const text = `font-sans text-[13px] leading-relaxed ${isDarkMode ? 'text-slate-300' : 'text-slate-600'}`;

  return (
    <DashboardSection
      title={t('options_search_title')}
      subtitle={t('options_search_subtitle')}
      icon={<FiSearch size={20} />}
      isDarkMode={isDarkMode}
      colorTheme="indigo"
      headerClassName="py-5 px-8"
      contentClassName="flex flex-col gap-4 px-8 py-6"
    >
      <label htmlFor="wg-search-provider" className={text}>
        {t('options_search_provider')}
      </label>
      <select id="wg-search-provider" className={field} value={settings.provider} onChange={event => void choose(event.target.value as SearchProvider)}>
        {SERVICES.map(service => (
          <option key={service.value} value={service.value}>
            {service.label()}
          </option>
        ))}
      </select>
      {current.keyField && (
        <>
          <label htmlFor="wg-search-key" className={text}>
            {t('options_search_key', [current.label()])}
          </label>
          <input
            id="wg-search-key"
            type="password"
            autoComplete="off"
            className={field}
            value={settings.keys[current.keyField]}
            onChange={event => void save({ keys: { ...settings.keys, [current.keyField!]: event.target.value } })}
          />
          <p className={text}>
            {t('options_search_privacy', [current.label()])}{' '}
            <a href={current.signup} target="_blank" rel="noreferrer noopener" className="underline">
              {t('options_search_getKey')}
            </a>
          </p>
        </>
      )}
      <p className={text}>{note || t('options_search_fallback')}</p>
    </DashboardSection>
  );
};
