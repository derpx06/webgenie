import { useEffect, useState } from 'react';
import { type AdvancedSettingsConfig, advancedSettingsStore, DEFAULT_ADVANCED_SETTINGS } from '@extension/storage';
import { t } from '@extension/i18n';
import { FiActivity, FiTerminal } from 'react-icons/fi';
import { DashboardSection } from './shared/DashboardSection';
import { SettingTextInput, SettingToggle } from './GeneralSettingsComponents';
import { useGeneralSettings } from './useGeneralSettings';

interface DeveloperSettingsProps {
  isDarkMode?: boolean;
}

const TRACE_DB = 'WebGenieTraces';

// Reads the background's trace table directly: extension pages share one IndexedDB origin.
function traceStoreRequest<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(TRACE_DB);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('records')) {
        db.close();
        resolve(undefined);
        return;
      }
      const request = run(db.transaction('records', mode).objectStore('records'));
      request.onsuccess = () => {
        resolve(request.result);
        db.close();
      };
      request.onerror = () => {
        reject(request.error);
        db.close();
      };
    };
  });
}

async function downloadTraces(): Promise<number> {
  const records = (await traceStoreRequest<unknown[]>('readonly', store => store.getAll())) ?? [];
  if (records.length === 0) return 0;
  const blob = new Blob([records.map(entry => JSON.stringify(entry)).join('\n')], { type: 'application/x-ndjson' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `webgenie-traces-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return records.length;
}

const DEFAULT_ENDPOINT = 'https://api.smith.langchain.com';

/** Developer options: stored confirmations, the local trace store, and sending model calls to the user's LangSmith. */
export const DeveloperSettings = ({ isDarkMode = false }: DeveloperSettingsProps) => {
  const [status, setStatus] = useState('');
  const [settings, setSettings] = useState<AdvancedSettingsConfig>(DEFAULT_ADVANCED_SETTINGS);
  const { settings: general, update: updateGeneral } = useGeneralSettings();

  useEffect(() => {
    const read = () => void advancedSettingsStore.getSettings().then(setSettings);
    read();
    return advancedSettingsStore.subscribe(read);
  }, []);

  const update = (changes: Partial<AdvancedSettingsConfig>) => {
    setSettings(prev => ({ ...prev, ...changes }));
    void advancedSettingsStore.updateSettings(changes);
  };

  /** A button whose result, or failure, is said in the line under the buttons. */
  const action = (label: string, run: () => Promise<string>) => (
    <button
      type="button"
      className="wg-btn-soft"
      onClick={() =>
        run()
          .then(setStatus)
          .catch(error => setStatus(t('dev_failed', [error instanceof Error ? error.message : String(error)])))
      }>
      {label}
    </button>
  );

  const clearConfirmations = async () => {
    const keys = Object.keys(await chrome.storage.local.get(null)).filter(key => key.startsWith('auto_confirm'));
    await chrome.storage.local.remove(keys);
    return t('dev_confirmations_cleared', [String(keys.length)]);
  };
  const saveTraces = async () => {
    const count = await downloadTraces();
    return count ? t('dev_traces_downloaded', [String(count)]) : t('dev_traces_none');
  };
  const clearTraces = async () => {
    await traceStoreRequest('readwrite', store => store.clear());
    return t('dev_traces_cleared');
  };

  return (
    <div className="flex flex-col gap-6">
      <DashboardSection title={t('dev_title')} subtitle={t('dev_sub')} icon={<FiTerminal size={20} />} isDarkMode={isDarkMode} contentClassName="flex flex-col">
        <SettingToggle title={t('dev_enable')} desc={t('dev_enable_desc')} checked={settings.enableDeveloperOptions} onChange={enableDeveloperOptions => update({ enableDeveloperOptions })} />
        {settings.enableDeveloperOptions && (
          <>
            <SettingToggle title={t('dev_dom')} desc={t('dev_dom_desc')} checked={settings.logDOMSnapshot} onChange={logDOMSnapshot => update({ logDOMSnapshot })} severity="caution" />
            <SettingToggle title={t('dev_traces')} desc={t('dev_traces_desc')} checked={settings.captureTraces} onChange={captureTraces => update({ captureTraces })} severity="caution" />
          </>
        )}
        <div className="flex flex-wrap items-center gap-3 px-7 py-4 max-sm:px-4">
          {action(t('dev_confirmations_clear'), clearConfirmations)}
          {/* Offered with capture off too: turning it off keeps what was recorded. */}
          {action(t('dev_traces_download'), saveTraces)}
          {action(t('dev_traces_clear'), clearTraces)}
        </div>
        <p role="status" className={`wg-meta px-7 max-sm:px-4 ${status ? 'pb-4' : ''}`}>
          {status}
        </p>
      </DashboardSection>

      <DashboardSection title={t('dev_langsmith')} subtitle={t('dev_langsmith_sub')} icon={<FiActivity size={20} />} isDarkMode={isDarkMode} colorTheme="rose" contentClassName="flex flex-col">
        <SettingToggle title={t('dev_langsmith_enable')} desc={t('dev_langsmith_enable_desc')} checked={general.enableTracing} onChange={value => void updateGeneral('enableTracing', value)} severity="caution" />
        {general.enableTracing && (
          <>
            <SettingTextInput
              title={t('dev_langsmith_key')}
              desc={general.langsmithApiKey ? t('dev_langsmith_key_desc') : t('dev_langsmith_key_missing')}
              value={general.langsmithApiKey}
              isSecret
              onChange={value => void updateGeneral('langsmithApiKey', value)}
            />
            <SettingTextInput
              title={t('dev_langsmith_endpoint')}
              desc={t('dev_langsmith_endpoint_desc')}
              value={general.langsmithEndpoint}
              placeholder={DEFAULT_ENDPOINT}
              onChange={value => void updateGeneral('langsmithEndpoint', value)}
            />
            <SettingTextInput
              title={t('dev_langsmith_project')}
              desc={t('dev_langsmith_project_desc')}
              value={general.langsmithProject}
              placeholder="web-surfer"
              onChange={value => void updateGeneral('langsmithProject', value)}
            />
          </>
        )}
      </DashboardSection>
    </div>
  );
};
