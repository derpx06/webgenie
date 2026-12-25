import type { CSSProperties, ReactNode } from 'react';
import { t } from '@extension/i18n';
import { REPO_URL } from '@extension/shared';
import type { ChatSessionMetadata } from '@extension/storage';
import type { FavoritePrompt } from '@extension/storage/lib/prompt/favorites';
import { IconBookmark, IconClose, IconForm, IconModeResearch, IconPrice, IconSummary } from './icons';
import { relativeTime } from './time';

interface EmptyChatProps {
  onSelectPrompt: (text: string) => void;
  recentSessions?: ChatSessionMetadata[];
  onSelectSession?: (sessionId: string) => void;
  /** Requests bookmarked in the history, to start from again. */
  savedPrompts?: FavoritePrompt[];
  onDeletePrompt?: (id: number) => void;
  onDebugExtractDom?: () => void;
  isDebugExtractingDom?: boolean;
  /** The composer. */
  children?: ReactNode;
}

/** Starting points, phrased as the tasks a person would type; each tile takes one of the theme's colours. */
const SUGGESTIONS = [
  { Icon: IconSummary, title: () => t('empty_s1_title'), sub: () => t('empty_s1_sub'), prompt: () => t('empty_s1_prompt'), color: 'var(--wg-primary)' },
  { Icon: IconPrice, title: () => t('empty_s2_title'), sub: () => t('empty_s2_sub'), prompt: () => t('empty_s2_prompt'), color: 'var(--wg-mode-auto)' },
  { Icon: IconForm, title: () => t('empty_s3_title'), sub: () => t('empty_s3_sub'), prompt: () => t('empty_s3_prompt'), color: 'var(--wg-mode-swarm)' },
  { Icon: IconModeResearch, title: () => t('empty_s4_title'), sub: () => t('empty_s4_sub'), prompt: () => t('empty_s4_prompt'), color: 'var(--wg-secondary)' },
];

/** Motes rising from the lamp: left %, bottom px, size px, drift px, duration s, delay s, colour. */
const DUST: [number, number, number, number, number, number, string][] = [
  [38, 40, 3, -14, 5.5, 0, 'var(--wg-primary-2)'],
  [46, 52, 2, 10, 6.5, 1.2, 'rgb(190 160 240)'],
  [54, 46, 2.5, -6, 7, 2.6, 'var(--wg-primary)'],
  [60, 38, 2, 16, 6, 0.6, 'var(--wg-secondary)'],
  [42, 30, 1.5, 8, 8, 3.4, 'rgb(190 160 240)'],
  [50, 58, 2, -18, 7.5, 4.2, 'var(--wg-primary-2)'],
  [57, 26, 1.5, 4, 6.8, 1.9, 'var(--wg-primary)'],
];

const greeting = () => {
  const h = new Date().getHours();
  return h < 5 ? t('empty_greet_evening') : h < 12 ? t('empty_greet_morning') : h < 18 ? t('empty_greet_afternoon') : t('empty_greet_evening');
};

/** The lamp with its glow and rising dust: the one decorative moment in the panel. */
export const Lamp = () => (
  <div className="wg-hero-lamp" aria-hidden="true">
    <img src={chrome.runtime.getURL('webgenie-logo.png')} alt="" />
    <span className="wg-dust">
      {DUST.map(([left, bottom, size, x, d, l, c], i) => (
        <i
          key={i}
          style={
            {
              left: `${left}%`,
              bottom,
              width: size,
              height: size,
              '--wg-x': `${x}px`,
              '--wg-d': `${d}s`,
              '--wg-l': `${l}s`,
              '--wg-c': c,
            } as CSSProperties
          }
        />
      ))}
    </span>
  </div>
);

/**
 * A new chat: the lamp, a greeting, the composer, then a few starting points and the latest chats. Typing a task is
 * the one thing to do here, so nothing else competes with the composer.
 */
const EmptyChat = ({ onSelectPrompt, recentSessions = [], onSelectSession, savedPrompts = [], onDeletePrompt, onDebugExtractDom, isDebugExtractingDom = false, children }: EmptyChatProps) => {
  const recent = [...recentSessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  return (
    <div className="wg-scroll">
      <div className="flex min-h-full flex-col">
        <div className="wg-hero px-6 pb-6 pt-10">
          <Lamp />
          <h1 className="wg-hero-title">{greeting()}</h1>
          <p className="wg-hero-sub">{t('empty_sub')}</p>
        </div>

        <div className="wg-composer wg-composer-hero">{children}</div>

        <div className="flex flex-col gap-5 px-4 pb-6 pt-4">
          <div className="wg-sugg">
            {SUGGESTIONS.map(({ Icon, title, sub, prompt, color }) => (
              <button key={title()} type="button" className="wg-sugg-card" onClick={() => onSelectPrompt(prompt())}>
                <span className="wg-tile wg-tile-sm" style={{ '--wg-tile': color } as CSSProperties}>
                  <Icon size={15} />
                </span>
                <span>
                  <span className="wg-sugg-title">{title()}</span>
                  <span className="wg-sugg-sub">{sub()}</span>
                </span>
              </button>
            ))}
          </div>

          {savedPrompts.length > 0 && (
            <section aria-labelledby="wg-saved">
              <h2 id="wg-saved" className="wg-group-label" style={{ marginLeft: 10 }}>
                {t('empty_saved')}
              </h2>
              <ul>
                {savedPrompts.map(prompt => (
                  <li key={prompt.id} className="flex items-center gap-1">
                    <button type="button" className="wg-row min-w-0 flex-1" title={prompt.content} onClick={() => onSelectPrompt(prompt.content)}>
                      <IconBookmark size={15} style={{ color: 'var(--wg-text-3)' }} />
                      <span className="wg-row-title min-w-0 flex-1" style={{ fontWeight: 400, fontSize: 'var(--wg-fs-base)' }}>
                        {prompt.title}
                      </span>
                    </button>
                    <button type="button" className="wg-icon-btn" style={{ width: 28, height: 28 }} onClick={() => onDeletePrompt?.(prompt.id)} aria-label={`${t('chat_bookmarks_delete')}: ${prompt.title}`} title={t('chat_bookmarks_delete')}>
                      <IconClose size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {recent.length > 0 && onSelectSession && (
            <section aria-labelledby="wg-recent">
              <h2 id="wg-recent" className="wg-group-label" style={{ marginLeft: 10 }}>
                {t('empty_recent')}
              </h2>
              <ul>
                {recent.map(session => (
                  <li key={session.id}>
                    <button type="button" className="wg-row" onClick={() => onSelectSession(session.id)}>
                      <span className="min-w-0 flex-1">
                        <span className="wg-row-title" style={{ fontWeight: 400, fontSize: 'var(--wg-fs-base)' }}>
                          {session.title}
                        </span>
                      </span>
                      <span className="wg-meta wg-num shrink-0">{relativeTime(session.updatedAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <a className="wg-meta wg-foot-link self-center" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            {t('link_github_open')}
          </a>

          {onDebugExtractDom && (
            <button type="button" className="wg-btn wg-btn-quiet self-start" onClick={onDebugExtractDom} disabled={isDebugExtractingDom}>
              {isDebugExtractingDom ? 'Extracting DOM…' : 'Debug: extract DOM'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default EmptyChat;
