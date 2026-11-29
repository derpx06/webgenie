import { useState, useEffect } from 'react';
import '@src/Options.css';
import { withErrorBoundary, withSuspense } from '@extension/shared';
import { t } from '@extension/i18n';
import { FiSettings, FiCpu, FiShield, FiHelpCircle, FiSliders } from 'react-icons/fi';
import { GeneralSettings } from './components/GeneralSettings';
import { ModelSettings } from './components/ModelSettings';
import { FirewallSettings } from './components/FirewallSettings';
import { AnalyticsSettings } from './components/AnalyticsSettings';
import { AdvancedSettings } from './components/AdvancedSettings';
import { DeveloperSettings } from './components/DeveloperSettings';
import { TraceDashboard } from './components/TraceDashboard';
import { OptionsSidebar, OptionsBackground, OptionsHeader } from './components/Layout';

// Four places, named by what people come to change. Analytics, traces and developer options live under Advanced.
export type TabTypes = 'models' | 'general' | 'firewall' | 'advanced' | 'help';

export const TABS: { id: TabTypes; icon: React.ComponentType<{ className?: string; size?: number }>; label: string }[] = [
  { id: 'models', icon: FiCpu, label: t('options_tabs_models') },
  { id: 'general', icon: FiSettings, label: t('options_tabs_general') },
  { id: 'firewall', icon: FiShield, label: t('options_tabs_sites') },
  { id: 'advanced', icon: FiSliders, label: t('options_tabs_advanced') },
  { id: 'help', icon: FiHelpCircle, label: t('options_tabs_help') },
];

const SUBTITLES: Record<TabTypes, string> = {
  models: t('options_sub_models'),
  general: t('options_sub_general'),
  firewall: t('options_sub_sites'),
  advanced: t('options_sub_advanced'),
  help: '',
};

/** Old addresses (#analytics, #traces, #developer) still open the tab that now holds them. */
const tabFromHash = (hash: string): TabTypes | null =>
  TABS.some(tab => tab.id === hash) ? (hash as TabTypes) : ['analytics', 'traces', 'developer'].includes(hash) ? 'advanced' : null;

/** One part of Advanced, closed until opened, so the page shows four headings instead of every control at once. */
const Fold = ({ title, children, isDarkMode }: { title: string; children: React.ReactNode; isDarkMode: boolean }) => (
  <details className={`group rounded-2xl border ${isDarkMode ? 'border-white/10' : 'border-slate-200'}`}>
    <summary className="cursor-pointer select-none px-6 py-4 font-sans text-[15px] font-semibold">{title}</summary>
    <div className="px-2 pb-6">{children}</div>
  </details>
);

/**
 * The Options component is the main entry point for the extension's configuration page.
 * It provides a tabbed interface for managing model settings, language preferences,
 * firewall rules, and analytics.
 */
const Options = () => {
  const [activeTab, setActiveTab] = useState<TabTypes>(() => {
    return tabFromHash(window.location.hash.replace('#', '')) ?? 'models';
  });
  const [isDarkMode, setIsDarkMode] = useState(true);

  useEffect(() => {
    const darkModeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    setIsDarkMode(darkModeMediaQuery.matches);
    const handleChange = (e: MediaQueryListEvent) => setIsDarkMode(e.matches);
    darkModeMediaQuery.addEventListener('change', handleChange);
    
    const handleHashChange = () => {
      const tab = tabFromHash(window.location.hash.replace('#', ''));
      if (tab) setActiveTab(tab);
    };
    window.addEventListener('hashchange', handleHashChange);
    
    return () => {
      darkModeMediaQuery.removeEventListener('change', handleChange);
      window.removeEventListener('hashchange', handleHashChange);
    };
  }, []);

  const handleTabClick = (tabId: TabTypes) => {
    if (tabId === 'help') {
      window.open('https://github.com/derpx06/webgenie#readme', '_blank', 'noopener,noreferrer');
    } else {
      setActiveTab(tabId);
      window.location.hash = tabId;
    }
  };

  const renderTabContent = () => {
    switch (activeTab) {
      case 'general': return <GeneralSettings isDarkMode={isDarkMode} />;
      case 'models': return <ModelSettings isDarkMode={isDarkMode} />;
      case 'firewall': return <FirewallSettings isDarkMode={isDarkMode} />;
      case 'advanced':
        return (
          <div className="flex flex-col gap-4">
            <Fold title={t('options_fold_tools')} isDarkMode={isDarkMode}><AdvancedSettings isDarkMode={isDarkMode} /></Fold>
            <Fold title={t('options_fold_usage')} isDarkMode={isDarkMode}><AnalyticsSettings isDarkMode={isDarkMode} /></Fold>
            <Fold title={t('options_fold_developer')} isDarkMode={isDarkMode}><DeveloperSettings isDarkMode={isDarkMode} /></Fold>
            <Fold title={t('options_tabs_traces')} isDarkMode={isDarkMode}><TraceDashboard isDarkMode={isDarkMode} /></Fold>
          </div>
        );
      default: return null;
    }
  };

  return (
    <div className={`min-h-screen overflow-hidden font-sans transition-colors duration-500 ${isDarkMode ? 'bg-[#0f1117] text-white' : 'bg-[#f8fafc] text-slate-900'}`}>
      <OptionsBackground isDarkMode={isDarkMode} />

      <div className="relative z-10 flex h-screen overflow-hidden">
        <OptionsSidebar
          activeTab={activeTab}
          onTabClick={handleTabClick}
          isDarkMode={isDarkMode}
          onToggleDarkMode={() => setIsDarkMode(!isDarkMode)}
        />

        <main className="scrollbar-none custom-scrollbar min-w-0 flex-1 overflow-y-auto overflow-x-hidden pb-20">
          <div className="mx-auto max-w-7xl px-4 py-10 md:px-8">
            <OptionsHeader title={TABS.find(t => t.id === activeTab)?.label || ''} subtitle={SUBTITLES[activeTab]} isDarkMode={isDarkMode} />

            <div className="animate-[fadeUp_0.6s_ease-out_0.2s_both]">
              {renderTabContent()}
            </div>
          </div>
        </main>
      </div>

      {/* Premium Toast Notification */}
      <div id="toast" className={`fixed bottom-8 right-8 z-[100] flex translate-y-20 scale-90 items-center gap-3 rounded-2xl border px-6 py-4 opacity-0 shadow-2xl transition-all duration-500 ${isDarkMode ? 'border-emerald-500/30 bg-[#1a1c23] text-white' : 'border-emerald-100 bg-white text-slate-900'}`}>
        <div className="flex size-8 items-center justify-center rounded-full bg-emerald-500 shadow-lg shadow-emerald-500/20">
          <svg fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" className="size-4">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </div>
        <div className="flex flex-col">
          <span className="text-xs font-black uppercase tracking-widest">Success</span>
          <span className="text-[13px] font-medium opacity-60">Preferences synchronized.</span>
        </div>
      </div>

      <style dangerouslySetInnerHTML={{
        __html: `
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes fadeUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
        .custom-scrollbar::-webkit-scrollbar { width: 6px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: rgba(99, 102, 241, 0.1); border-radius: 20px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: rgba(99, 102, 241, 0.2); }
      ` }} />
    </div>
  );
};

export default withErrorBoundary(withSuspense(Options, <div>Loading...</div>), <div>Error Occurred</div>);
