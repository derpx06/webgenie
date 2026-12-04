import { useEffect, useState, type CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { firewallStore } from '@extension/storage';
import type { TabTypes } from '../Options';
import { TABS } from '../Options';

interface OptionsSidebarProps {
  activeTab: TabTypes;
  onTabClick: (tabId: TabTypes) => void;
}

type FirewallState = 'on' | 'open' | 'off';

export const OptionsSidebar = ({ activeTab, onTabClick }: OptionsSidebarProps) => {
  const [firewall, setFirewall] = useState<FirewallState>('on');

  useEffect(() => {
    const read = async () => {
      const config = await firewallStore.getFirewall().catch(() => null);
      if (!config) return;
      setFirewall(!config.enabled ? 'off' : config.allowList.length === 0 && config.denyList.length === 0 ? 'open' : 'on');
    };
    void read();
    return firewallStore.subscribe(() => void read());
  }, []);

  return (
    <aside className="wg-options-side">
      <div className="flex items-center gap-2.5 px-3 pb-6 pt-1 max-md:justify-center max-md:px-0">
        <img src={chrome.runtime.getURL('icon-128.png')} alt="" className="size-8 object-contain" />
        <span className="text-[16px] font-semibold tracking-tight max-md:hidden">WebGenie</span>
      </div>

      <nav className="flex flex-1 flex-col gap-0.5" aria-label={t('options_nav_header')}>
        {TABS.map(item => (
          <button
            key={item.id}
            type="button"
            onClick={() => onTabClick(item.id)}
            title={item.label}
            aria-current={activeTab === item.id ? 'page' : undefined}
            className="wg-options-nav">
            <span className="wg-tile wg-tile-sm" style={{ '--wg-tile': item.color } as CSSProperties}>
              <item.icon size={15} />
            </span>
            <span className="flex-1 text-left max-md:hidden">{item.label}</span>
            {item.id === 'firewall' && firewall !== 'on' && (
              <span className="wg-meta max-md:hidden">{firewall === 'off' ? t('options_firewall_off') : t('options_firewall_open')}</span>
            )}
          </button>
        ))}
      </nav>

      <p className="wg-meta px-3 max-md:hidden">WebGenie v{chrome.runtime.getManifest().version}</p>
    </aside>
  );
};

export const OptionsHeader = ({ title, subtitle }: { title: string; subtitle: string }) => (
  <header className="mb-8 flex flex-col gap-1.5">
    <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.02em]">{title}</h1>
    {subtitle && <p className="max-w-xl text-[15px] leading-relaxed" style={{ color: 'var(--wg-text-3)' }}>{subtitle}</p>}
  </header>
);
