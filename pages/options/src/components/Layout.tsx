import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { ISSUES_URL, REPO_URL } from '@extension/shared';
import { firewallStore } from '@extension/storage';
import type { TabTypes } from '../Options';
import { TABS } from '../Options';
import { findSettings, type SettingEntry } from '../settingsIndex';

interface OptionsSidebarProps {
  activeTab: TabTypes;
  onTabClick: (tabId: TabTypes) => void;
  onJump: (entry: SettingEntry) => void;
}

/**
 * Find a setting: type a few words, then Enter or click to go straight to it on whatever tab it lives. Arrow keys move
 * through the matches, Esc clears. Ctrl+K or / from anywhere on the page puts the cursor here.
 */
const FindSetting = ({ onJump }: { onJump: (entry: SettingEntry) => void }) => {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const matches = findSettings(query).slice(0, 8);
  const tabName = (entry: SettingEntry) => TABS.find(tab => tab.id === entry.tab)?.label ?? '';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
      if ((event.key === 'k' && (event.ctrlKey || event.metaKey)) || (event.key === '/' && !typing)) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (entry: SettingEntry | undefined) => {
    if (!entry) return;
    onJump(entry);
    setQuery('');
    input.current?.blur();
  };

  return (
    <div className="wg-find max-md:hidden">
      <input
        ref={input}
        type="search"
        value={query}
        placeholder={t('options_find_placeholder')}
        aria-label={t('options_find_placeholder')}
        role="combobox"
        aria-expanded={matches.length > 0}
        aria-controls="wg-find-list"
        aria-activedescendant={matches.length > 0 ? `wg-find-${active}` : undefined}
        onChange={event => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive(index => (index + step + matches.length) % Math.max(matches.length, 1));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            go(matches[active]);
          } else if (event.key === 'Escape') {
            setQuery('');
          }
        }}
      />
      <kbd className="wg-find-key" aria-hidden="true">/</kbd>
      {query.trim() && (
        <ul id="wg-find-list" role="listbox" className="wg-find-list">
          {matches.length === 0 ? (
            <li className="wg-find-empty">{t('options_find_none')}</li>
          ) : (
            matches.map((entry, index) => (
              <li
                key={`${entry.tab}/${entry.id}`}
                id={`wg-find-${index}`}
                role="option"
                aria-selected={index === active}
                onMouseEnter={() => setActive(index)}
                onMouseDown={event => {
                  event.preventDefault();
                  go(entry);
                }}>
                <span className="truncate">{entry.title()}</span>
                <span className="wg-meta shrink-0">{tabName(entry)}</span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
};

type FirewallState = 'on' | 'open' | 'off';

export const OptionsSidebar = ({ activeTab, onTabClick, onJump }: OptionsSidebarProps) => {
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

      <FindSetting onJump={onJump} />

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
            <span className="flex min-w-0 flex-1 flex-col text-left max-md:hidden">
              <span>{item.label}</span>
              {item.hint && <span className="wg-nav-hint">{item.hint}</span>}
            </span>
            {item.id === 'firewall' && firewall !== 'on' && (
              <span className="wg-meta max-md:hidden">{firewall === 'off' ? t('options_firewall_off') : t('options_firewall_open')}</span>
            )}
          </button>
        ))}
      </nav>

      <div className="wg-side-foot max-md:hidden">
        <p className="wg-meta">WebGenie v{chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version}</p>
        <p className="wg-meta flex gap-3">
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
            {t('link_github')}
          </a>
          <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer">
            {t('link_report')}
          </a>
        </p>
      </div>
    </aside>
  );
};

export const OptionsHeader = ({ title, subtitle }: { title: string; subtitle: string }) => (
  <header className="mb-8 flex flex-col gap-1.5">
    <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.02em]">{title}</h1>
    {subtitle && <p className="max-w-2xl text-pretty text-[15px] leading-relaxed" style={{ color: 'var(--wg-text-3)' }}>{subtitle}</p>}
  </header>
);
