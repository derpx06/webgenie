import { useEffect, useState, type ReactNode } from 'react';
import { withErrorBoundary, withSuspense } from '@extension/shared';
import { t } from '@extension/i18n';
import { FiCpu, FiDroplet, FiHelpCircle, FiSettings, FiShield, FiSliders } from 'react-icons/fi';
import { GeneralSettings } from './components/GeneralSettings';
import { ModelSettings } from './components/ModelSettings';
import { FirewallSettings } from './components/FirewallSettings';
import { AnalyticsSettings } from './components/AnalyticsSettings';
import { AdvancedSettings } from './components/AdvancedSettings';
import { DeveloperSettings } from './components/DeveloperSettings';
import { TraceDashboard } from './components/TraceDashboard';
import { AppearanceSettings } from './components/AppearanceSettings';
import { OptionsSidebar, OptionsHeader } from './components/Layout';
import { appearanceAttrs, useAppearance } from './useAppearance';

export type TabTypes = 'models' | 'general' | 'appearance' | 'firewall' | 'advanced' | 'help';

/** Each place in settings, named by what people come to change, with its own tile colour. */
export const TABS: { id: TabTypes; icon: React.ComponentType<{ className?: string; size?: number }>; label: string; color: string }[] = [
  { id: 'models', icon: FiCpu, label: t('options_tabs_models'), color: 'var(--wg-primary)' },
  { id: 'general', icon: FiSettings, label: t('options_tabs_general'), color: 'var(--wg-mode-auto)' },
  { id: 'appearance', icon: FiDroplet, label: t('options_tabs_appearance'), color: 'var(--wg-secondary)' },
  { id: 'firewall', icon: FiShield, label: t('options_tabs_sites'), color: 'var(--wg-ok)' },
  { id: 'advanced', icon: FiSliders, label: t('options_tabs_advanced'), color: 'var(--wg-mode-swarm)' },
  { id: 'help', icon: FiHelpCircle, label: t('options_tabs_help'), color: 'var(--wg-text-3)' },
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

/** One part of Advanced, closed until opened, so the page shows four headings instead of every control at once. */
const Fold = ({ title, children }: { title: string; children: ReactNode }) => (
  <details className="wg-fold">
    <summary>{title}</summary>
    <div className="px-2 pb-6">{children}</div>
  </details>
);

/** The settings page: a sidebar of places and the selected one beside it, in the theme from Appearance. */
const Options = () => {
  const [activeTab, setActiveTab] = useState<TabTypes>(() => tabFromHash(window.location.hash.replace('#', '')) ?? 'models');
  const appearance = useAppearance();
  const isDarkMode = appearance.isDark;

  useEffect(() => {
    const onHash = () => {
      const tab = tabFromHash(window.location.hash.replace('#', ''));
      if (tab) setActiveTab(tab);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const handleTabClick = (tabId: TabTypes) => {
    if (tabId === 'help') {
      window.open('https://github.com/derpx06/webgenie#readme', '_blank', 'noopener,noreferrer');
      return;
    }
    setActiveTab(tabId);
    window.location.hash = tabId;
  };

  const content = () => {
    switch (activeTab) {
      case 'general':
        return <GeneralSettings isDarkMode={isDarkMode} />;
      case 'models':
        return <ModelSettings isDarkMode={isDarkMode} />;
      case 'appearance':
        return <AppearanceSettings appearance={appearance} />;
      case 'firewall':
        return <FirewallSettings isDarkMode={isDarkMode} />;
      case 'advanced':
        return (
          <div className="flex flex-col gap-3">
            <Fold title={t('options_fold_tools')}>
              <AdvancedSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold title={t('options_fold_usage')}>
              <AnalyticsSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold title={t('options_fold_developer')}>
              <DeveloperSettings isDarkMode={isDarkMode} />
            </Fold>
            <Fold title={t('options_tabs_traces')}>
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
      <OptionsSidebar activeTab={activeTab} onTabClick={handleTabClick} />
      <main className="wg-options-main">
        <div className="mx-auto max-w-5xl px-6 py-10 md:px-12">
          <OptionsHeader title={TABS.find(tab => tab.id === activeTab)?.label ?? ''} subtitle={SUBTITLES[activeTab]} />
          <div key={activeTab} className="wg-options-body">
            {content()}
          </div>
        </div>
      </main>
    </div>
  );
};

export default withErrorBoundary(withSuspense(Options, <div />), <div>Error Occurred</div>);
