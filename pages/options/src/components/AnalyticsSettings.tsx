import { useEffect, useState } from 'react';
import { analyticsSettingsStore, chatHistoryStore, DEFAULT_ANALYTICS_SETTINGS } from '@extension/storage';
import { t } from '@extension/i18n';
import { FiActivity, FiShield } from 'react-icons/fi';
import { DashboardSection } from './shared/DashboardSection';
import { SettingToggle } from './GeneralSettingsComponents';

interface AnalyticsSettingsProps {
  isDarkMode: boolean;
}

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const short = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

/** What this browser has used, counted here from the services' own answers, and the usage report, off until turned on. */
export const AnalyticsSettings = ({ isDarkMode }: AnalyticsSettingsProps) => {
  const [settings, setSettings] = useState(DEFAULT_ANALYTICS_SETTINGS);
  const [chats, setChats] = useState({ total: 0, recent: 0, messages: 0 });

  useEffect(() => {
    const read = async () => {
      setSettings(await analyticsSettingsStore.getSettings());
      const sessions = await chatHistoryStore.getSessionsMetadata();
      setChats({
        total: sessions.length,
        recent: sessions.filter(session => session.createdAt >= Date.now() - MONTH_MS).length,
        messages: sessions.reduce((sum, session) => sum + (session.messageCount ?? 0), 0),
      });
    };
    const load = () => void read().catch(error => console.error('Could not read the usage numbers:', error));
    load();
    return analyticsSettingsStore.subscribe(load);
  }, []);

  const stats: [string, number][] = [
    [t('usage_tokensIn'), settings.totalInputTokens],
    [t('usage_tokensOut'), settings.totalOutputTokens],
    [t('usage_chatsRecent'), chats.recent],
    [t('usage_chatsTotal'), chats.total],
    [t('usage_messages'), chats.messages],
  ];

  return (
    <div className="flex flex-col gap-6">
      <DashboardSection title={t('usage_title')} subtitle={t('usage_sub')} icon={<FiActivity size={20} />} isDarkMode={isDarkMode}>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-5 px-7 py-5 max-sm:px-4 sm:grid-cols-3">
          {stats.map(([label, value]) => (
            <div key={label} className="flex flex-col-reverse gap-0.5">
              <dt className="wg-meta">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums tracking-tight" title={(value || 0).toLocaleString()}>
                {short.format(value || 0)}
              </dd>
            </div>
          ))}
        </dl>
        <p className="wg-meta px-7 pb-5 max-sm:px-4">{t('usage_note')}</p>
      </DashboardSection>

      <DashboardSection title={t('usage_report_title')} subtitle={t('usage_report_sub')} icon={<FiShield size={20} />} isDarkMode={isDarkMode}>
        <SettingToggle
          title={t('usage_report_toggle')}
          desc={t('usage_report_toggle_desc')}
          checked={settings.enabled}
          onChange={enabled => {
            setSettings(prev => ({ ...prev, enabled }));
            void analyticsSettingsStore.updateSettings({ enabled });
          }}
        />
        <div className="flex flex-col gap-3 border-t px-7 py-5 text-[13px] leading-relaxed max-sm:px-4" style={{ borderColor: 'var(--wg-border)', color: 'var(--wg-text-2)' }}>
          <p>
            <strong>{t('usage_report_sends')}</strong> {t('usage_report_sends_desc')}
          </p>
          <p>
            <strong>{t('usage_report_never')}</strong> {t('usage_report_never_desc')}
          </p>
          <p>{t('usage_report_provider')}</p>
        </div>
      </DashboardSection>
    </div>
  );
};
