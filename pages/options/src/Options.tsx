import { useEffect, useState, type ReactNode } from 'react';
import { GUIDE_URL, withErrorBoundary, withSuspense } from '@extension/shared';
import { t } from '@extension/i18n';
import { FiChevronDown, FiCpu, FiDroplet, FiHelpCircle, FiSettings, FiShield, FiSliders } from 'react-icons/fi';
import { GeneralSettings } from './components/GeneralSettings';
import { ModelSettings } from './components/ModelSettings';
import { FirewallSettings } from './components/FirewallSettings';
import { AnalyticsSettings } from './components/AnalyticsSettings';
import { AdvancedSettings, FineTuning } from './components/AdvancedSettings';
import { DeveloperSettings } from './components/DeveloperSettings';
import { TraceDashboard } from './components/TraceDashboard';
import { AppearanceSettings } from './components/AppearanceSettings';
import { OptionsSidebar, OptionsHeader } from './components/Layout';
import { appearanceAttrs, useAppearance } from './useAppearance';
import { SETTINGS_INDEX, type FoldId, type SettingEntry } from './settingsIndex';

export type TabTypes = 'models' | 'general' | 'appearance' | 'firewall' | 'advanced' | 'help';

/** Each place in settings, named by what people come to change, with its own tile colour. */
export const TABS: { id: TabTypes; icon: React.ComponentType<{ className?: string; size?: number }>; label: string; hint: string; color: string }[] = [
  { id: 'models', icon: FiCpu, label: t('options_tabs_models'), hint: t('options_tabhint_models'), color: 'var(--wg-primary)' },
  { id: 'general', icon: FiSettings, label: t('options_tabs_general'), hint: t('options_tabhint_general'), color: 'var(--wg-mode-auto)' },
  { id: 'appearance', icon: FiDroplet, label: t('options_tabs_appearance'), hint: t('options_tabhint_appearance'), color: 'var(--wg-secondary)' },
  { id: 'firewall', icon: FiShield, label: t('options_tabs_sites'), hint: t('options_tabhint_firewall'), color: 'var(--wg-ok)' },
  { id: 'advanced', icon: FiSliders, label: t('options_tabs_advanced'), hint: t('options_tabhint_advanced'), color: 'var(--wg-mode-swarm)' },
  { id: 'help', icon: FiHelpCircle, label: t('options_tabs_help'), hint: t('options_tabhint_help'), color: 'var(--wg-text-3)' },
];

const SUBTITLES: Record<TabTypes, string> = {
  models: t('options_sub_models'),
  general: t('options_sub_general'),
  appearance: t('options_sub_appearance'),
  firewall: t('options_sub_sites'),
  advanced: t('options_sub_advanced'),
  help: '',
};

/** Old addresses (#analytics, #traces, #developer) still open the tab that now holds them. */
const tabFromHash = (hash: string): TabTypes | null =>
  TABS.some(tab => tab.id === hash) ? (hash as TabTypes) : ['analytics', 'traces', 'developer'].includes(hash) ? 'advanced' : null;

/** `#general/after-task` → the tab and, when it names one, the setting to show. */
const readHash = (): { tab: TabTypes | null; entry?: SettingEntry } => {
  const [tabPart, rowPart] = window.location.hash.replace('#', '').split('/');
  const tab = tabFromHash(tabPart);
  // An old address names a part of Advanced: open that part, not just the tab with everything folded.
  const row = rowPart ?? { analytics: 'fold-usage', developer: 'fold-developer', traces: 'fold-traces' }[tabPart];
  return { tab, entry: row ? SETTINGS_INDEX.find(entry => entry.tab === tab && entry.id === row) : undefined };
};

/** One part of Advanced, closed until opened, so the page shows four headings instead of every control at once. */
const Fold = ({ id, title, hint, children }: { id: FoldId; title: string; hint: string; children: ReactNode }) => (
  <details id={`fold-${id}`} className="wg-fold">
    <summary>
      <span>
        {title}
        <span className="wg-meta block font-normal">{hint}</span>
      </span>
      <FiChevronDown size={18} aria-hidden />
    </summary>
    <div className="px-2 pb-6">{children}</div>
  </details>
);

/** The settings page: a sidebar of places and the selected one beside it, in the theme from Appearance. */
const Options = () => {
  const [activeTab, setActiveTab] = useState<TabTypes>(() => readHash().tab ?? 'models');
  // The setting to bring into view once its tab has rendered; a fresh object each time, so the same one can be found twice.
  const [target, setTarget] = useState<SettingEntry | null>(() => readHash().entry ?? null);
  const appearance = useAppearance();
  const isDarkMode = appearance.isDark;

  useEffect(() => {
    const onHash = () => {
      const { tab, entry } = readHash();
      if (tab) setActiveTab(tab);
      if (entry) setTarget({ ...entry });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Open its fold, scroll it to the middle of the page and flash it. The tab may still be rendering (or loading its
  // settings), so look for the row for up to a second.
  useEffect(() => {
    if (!target) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const show = () => {
      if (target.fold) (document.getElementById(`fold-${target.fold}`) as HTMLDetailsElement | null)?.setAttribute('open', '');
      const row = document.getElementById(target.id);
      if (!row) {
        if (++tries < 20) timer = setTimeout(show, 50);
        return;
      }
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.classList.remove('wg-flash');
      void row.offsetWidth; // restart the animation
      row.classList.add('wg-flash');
    };
    show();
    return () => clearTimeout(timer);
  }, [target]);

  /** Find a setting: switch to its tab, keep the address shareable, then bring the row into view. */
  const jumpTo = (entry: SettingEntry) => {
    setActiveTab(entry.tab);
    window.history.replaceState(null, '', `#${entry.tab}/${entry.id}`);
    setTarget({ ...entry });
  };

  const handleTabClick = (tabId: TabTypes) => {
    if (tabId === 'help') {
      window.open(GUIDE_URL, '_blank', 'noopener,noreferrer');
      return;
    }
    setActiveTab(tabId);
    window.location.hash = tabId;
  };

  const content = () => {
    switch (activeTab) {
      case 'general':
        return <GeneralSettings isDarkMode={isDarkMode} />;
      case 'appearance':
        return <AppearanceSettings appearance={appearance} />;
      case 'firewall':
        return <FirewallSettings isDarkMode={isDarkMode} />;
      case 'advanced':
        return (
          <div className="flex flex-col gap-3">
            <Fold id="tune" title={t('options_fold_tune')} hint={t('options_foldhint_tune')}>
              <FineTuning isDarkMode={isDarkMode} />
            </Fold>
            <Fold id="tools" title={t('options_fold_tools')} hint={t('options_foldhint_tools')}>
              <AdvancedSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold id="usage" title={t('options_fold_usage')} hint={t('options_foldhint_usage')}>
              <AnalyticsSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold id="developer" title={t('options_fold_developer')} hint={t('options_foldhint_developer')}>
              <DeveloperSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold id="traces" title={t('options_tabs_traces')} hint={t('options_foldhint_traces')}>
              <TraceDashboard isDarkMode={isDarkMode} />
            </Fold>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className="wg-root wg-options" {...appearanceAttrs(appearance)}>
      <OptionsSidebar activeTab={activeTab} onTabClick={handleTabClick} onJump={jumpTo} />
      <main className="wg-options-main">
        <div className="mx-auto max-w-5xl px-6 py-10 md:px-12">
          <OptionsHeader title={TABS.find(tab => tab.id === activeTab)?.label ?? ''} subtitle={SUBTITLES[activeTab]} />
          {/* Kept mounted: a key typed but not saved yet was gone after a look at another tab. */}
          <div className="wg-options-body" hidden={activeTab !== 'models'}>
            <ModelSettings isDarkMode={isDarkMode} />
          </div>
          <div key={activeTab} className="wg-options-body" hidden={activeTab === 'models'}>
            {content()}
          </div>
        </div>
      </main>
    </div>
  );
};

export default withErrorBoundary(withSuspense(Options, <div />), <div>Error Occurred</div>);
