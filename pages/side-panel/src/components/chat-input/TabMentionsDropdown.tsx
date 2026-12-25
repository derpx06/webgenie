import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { IconGlobe } from '../icons';

export interface Tab {
  id?: number;
  title?: string;
  url?: string;
  favIconUrl?: string;
}

interface TabMentionsDropdownProps {
  searchQuery: string;
  onSelect: (tab: Tab) => void;
  onClose: () => void;
}

const host = (url?: string) => {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, '') : '';
  } catch {
    return url ?? '';
  }
};

/** Open tabs to bring into the request, filtered by what follows the "@". */
export const TabMentionsDropdown = ({ searchQuery, onSelect, onClose }: TabMentionsDropdownProps) => {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    chrome.tabs?.query({}, all => setTabs(all.filter(tab => /^https?:/i.test(tab.url ?? ''))));
  }, []);

  const filtered = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return tabs.filter(tab => tab.title?.toLowerCase().includes(q) || tab.url?.toLowerCase().includes(q));
  }, [searchQuery, tabs]);

  useEffect(() => setSelectedIndex(0), [searchQuery]);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  // Captured on the window, before the message box sees the key: its Enter sends the message, half-typed "@tab" and all.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || filtered.length === 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setSelectedIndex(i => (i + step + filtered.length) % filtered.length);
      } else if (e.key === 'Enter' && filtered[selectedIndex]) {
        e.preventDefault();
        onSelect(filtered[selectedIndex]);
      } else if (e.key === 'Escape') {
        onClose();
      } else return;
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [filtered, selectedIndex, onSelect, onClose]);

  if (filtered.length === 0) return null;

  return (
    // Pressing the mouse here must not take focus from the box, which closes the list.
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus
    <div ref={listRef} onMouseDown={e => e.preventDefault()} className="wg-menu absolute inset-x-0 bottom-full z-50 mb-2 max-h-72 overflow-y-auto" style={{ background: 'var(--wg-surface)', backdropFilter: 'none' }} role="listbox" aria-label={t('chat_input_includeTab')}>
      <p className="wg-menu-label">{t('chat_input_includeTab')}</p>
      {filtered.map((tab, index) => (
        <button
          key={tab.id}
          type="button"
          role="option"
          aria-selected={index === selectedIndex}
          className="wg-menu-item items-center"
          style={index === selectedIndex ? { background: 'rgb(var(--wg-n-rgb) / 0.06)' } : undefined}
          onClick={() => onSelect(tab)}
          onMouseEnter={() => setSelectedIndex(index)}>
          <span className="wg-tile wg-tile-sm" style={{ '--wg-tile': 'var(--wg-text-3)' } as CSSProperties}>
            {tab.favIconUrl ? <img src={tab.favIconUrl} alt="" className="size-4" /> : <IconGlobe size={14} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="wg-menu-title truncate" style={{ fontSize: 'var(--wg-fs-base)' }}>
              {tab.title}
            </span>
            <span className="wg-menu-desc truncate">{host(tab.url)}</span>
          </span>
        </button>
      ))}
    </div>
  );
};
