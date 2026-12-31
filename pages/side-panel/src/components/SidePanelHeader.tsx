import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { appearanceSettingsStore, type TaskMode } from '@extension/storage';
import Menu from './Menu';
import { MODES, modeOf } from './modes';
import { IconBack, IconCheck, IconChevron, IconHistory, IconNewChat, IconSettings } from './icons';

interface SidePanelHeaderProps {
  showHistory: boolean;
  onBackToChat: () => void;
  onNewChat: () => void;
  onLoadHistory: () => void;
  mode: TaskMode;
  onModeChange: (mode: TaskMode) => void;
  defaultMode: TaskMode;
  /** What a live task is doing, for the badge that replaces the buttons while it runs. */
  live: 'working' | 'waiting' | 'paused' | null;
  /** How the last task ended, said aloud once. */
  ended: 'finished' | 'failed' | 'stopped' | null;
  /** When the live task started (ms), for the elapsed time. */
  startedAt: number | null;
  /** A task is running or has run in this chat: the mode is fixed for it. */
  modeLocked: boolean;
}

const fmt = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mmss = `${Math.floor(s / 60) % 60}:${String(s % 60).padStart(2, '0')}`;
  return s < 3600 ? mmss : `${Math.floor(s / 3600)}:${mmss.padStart(5, '0')}`;
};

/** The elapsed time, ticking once a second while the task runs. */
const Elapsed = ({ since }: { since: number }) => {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{fmt(now - since)}</>;
};

const openSettings = () => chrome.runtime.openOptionsPage();

const SidePanelHeader = ({
  showHistory,
  onBackToChat,
  onNewChat,
  onLoadHistory,
  mode,
  onModeChange,
  defaultMode,
  live,
  ended,
  startedAt,
  modeLocked,
}: SidePanelHeaderProps) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const current = modeOf(mode);

  if (showHistory) {
    return (
      <header className="wg-header">
        <div className="flex items-center gap-1">
          <button type="button" className="wg-icon-btn" onClick={onBackToChat} aria-label={t('nav_back_a11y')}>
            <IconBack />
          </button>
          <h1 className="wg-brand-name" style={{ fontSize: 'var(--wg-fs-lg)' }}>
            {t('chat_history_title')}
          </h1>
        </div>
      </header>
    );
  }

  const brand = (
    <>
      <img src={chrome.runtime.getURL('icon-128.png')} alt="" className="wg-brand-mark" />
      <span className="wg-brand-words">
        <span className="wg-brand-name">WebGenie</span>
        <span className={`wg-brand-mode wg-mode-${mode}`}>
          <span className="wg-mode-dot" aria-hidden="true" />
          {current.label()}
          {!modeLocked && <IconChevron size={14} />}
        </span>
      </span>
    </>
  );

  return (
    <header className={`wg-header ${live === 'working' ? 'wg-header-live' : ''}`}>
      {modeLocked ? (
        <div className="wg-brand">{brand}</div>
      ) : (
        <button
          ref={anchor}
          type="button"
          className="wg-brand"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`${t('mode_menu_a11y')}: ${current.label()}`}
          onClick={() => setMenuOpen(o => !o)}>
          {brand}
        </button>
      )}

      <Menu anchorRef={anchor} open={menuOpen} onClose={() => setMenuOpen(false)} label={t('mode_menu_a11y')}>
        {MODES.map(({ id, Icon, label, desc }) => (
          <button
            key={id}
            type="button"
            role="menuitemradio"
            aria-checked={id === mode}
            className="wg-menu-item"
            onClick={() => {
              onModeChange(id);
              setMenuOpen(false);
            }}>
            <span className="wg-tile" style={{ '--wg-tile': `var(--wg-mode-${id})` } as CSSProperties}>
              <Icon size={19} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="wg-menu-title">{label()}</span>
              <span className="wg-menu-desc">{desc()}</span>
            </span>
            {id === mode && <IconCheck size={16} style={{ color: 'var(--wg-text)', marginTop: 8 }} />}
          </button>
        ))}
        <div className="wg-menu-sep" />
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={defaultMode === mode}
          className="wg-menu-item items-center"
          onClick={() => void appearanceSettingsStore.updateSettings({ defaultMode: mode })}>
          <span className="wg-menu-title min-w-0 flex-1" style={{ fontWeight: 400, color: 'var(--wg-text-2)' }}>
            {t('mode_useForNew')}
          </span>
          <span className="wg-switch" aria-checked={defaultMode === mode} />
        </button>
      </Menu>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {/* Always there: a status that appears together with its text, or goes away at the end, is not read out. */}
        <span role="status" className="sr-only">
          {live === 'working' ? t('header_working') : live === 'waiting' ? t('header_needsYou') : live === 'paused' ? t('header_paused') : ended ? t(`header_${ended}`) : ''}
        </span>
        {live && (
          <span className={`wg-badge ${live === 'working' ? 'wg-tone-accent' : 'wg-tone-wait'}`} aria-hidden="true">
            {live === 'working' ? (
              <>
                <span className="wg-dot wg-dot-live" aria-hidden="true" />
                {t('header_working')}
                {startedAt && (
                  <span className="wg-num">
                    <Elapsed since={startedAt} />
                  </span>
                )}
              </>
            ) : live === 'waiting' ? (
              <>
                <span className="wg-dot" aria-hidden="true" />
                {t('header_needsYou')}
              </>
            ) : (
              t('header_paused')
            )}
          </span>
        )}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            className="wg-icon-btn"
            onClick={onNewChat}
            aria-label={t('nav_newChat_a11y')}
            title={t('nav_newChat_a11y')}>
            <IconNewChat />
          </button>
          <button
            type="button"
            className="wg-icon-btn"
            onClick={onLoadHistory}
            aria-label={t('nav_loadHistory_a11y')}
            title={t('nav_loadHistory_a11y')}>
            <IconHistory />
          </button>
          {!live && (
            <button
              type="button"
              className="wg-icon-btn"
              onClick={openSettings}
              aria-label={t('nav_settings_a11y')}
              title={t('nav_settings_a11y')}>
              <IconSettings />
            </button>
          )}
        </div>
      </div>
    </header>
  );
};

export default SidePanelHeader;
