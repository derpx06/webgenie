import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { Actors, chatHistoryStore } from '@extension/storage';
import { IconAlert, IconBookmark, IconCancel, IconCheck, IconQuestion, IconSearch, IconTrash } from './icons';
import { duration, relativeTime } from './time';

interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  messageCount?: number;
}

interface ChatHistoryListProps {
  sessions: ChatSession[];
  onSessionSelect: (sessionId: string) => void;
  onSessionDelete: (sessionId: string) => Promise<void>;
  onSessionBookmark: (sessionId: string) => void;
}

type Outcome = 'done' | 'failed' | 'stopped' | 'unfinished' | 'chat';
type Summary = { outcome: Outcome; took?: string; steps: number };
type Filter = 'all' | 'tasks' | 'chats';

const AGENTS = new Set<string>([Actors.PLANNER, Actors.NAVIGATOR, Actors.VALIDATOR]);

const OUTCOME_TILE: Record<Outcome, { color: string; Icon: typeof IconCheck }> = {
  done: { color: 'var(--wg-ok)', Icon: IconCheck },
  failed: { color: 'var(--wg-err)', Icon: IconAlert },
  stopped: { color: 'var(--wg-text-3)', Icon: IconCancel },
  unfinished: { color: 'var(--wg-text-3)', Icon: IconCancel },
  chat: { color: 'var(--wg-primary)', Icon: IconQuestion },
};

const subtitle = (s: Summary | undefined) => {
  if (!s) return '';
  if (s.outcome === 'failed') return t('chat_answer_failed');
  if (s.outcome === 'stopped') return t('chat_answer_cancelled');
  if (s.outcome === 'unfinished') return t('trail_unfinished');
  if (s.outcome === 'done' && s.took) return t('trail_doneIn', [s.took]);
  if (s.steps === 0) return '';
  return s.steps === 1 ? t('trail_stepOne') : t('trail_steps', [String(s.steps)]);
};

const dayGroup = (ts: number) => {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return t('history_today');
  if (d.toDateString() === yesterday.toDateString()) return t('history_yesterday');
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/** Past chats: search, filter, grouped by day, each with how it ended. Manage mode selects several to delete. */
const ChatHistoryList = ({ sessions, onSessionSelect, onSessionDelete, onSessionBookmark }: ChatHistoryListProps) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [summaries, setSummaries] = useState<Record<string, Summary>>({});

  // How each chat ended, read from its stored messages.
  useEffect(() => {
    let active = true;
    void Promise.all(
      sessions.map(async session => {
        const full = await chatHistoryStore.getSession(session.id).catch(() => null);
        const messages = full?.messages ?? [];
        const agent = messages.filter(m => AGENTS.has(m.actor));
        // The newest request and what followed it, not the whole chat: how that run ended and how long it took.
        const newest = messages.slice(messages.map(m => m.actor).lastIndexOf(Actors.USER));
        const ended = newest.reverse().find(m => m.actor === Actors.SYSTEM && (m.isFailed !== undefined || m.isCancelled));
        const outcome: Outcome = ended?.isFailed
          ? 'failed'
          : ended?.isCancelled
            ? 'stopped'
            : agent.length === 0
              ? 'chat'
              : ended
                ? 'done'
                : 'unfinished';
        const took = ended ? duration(ended.timestamp - newest[newest.length - 1].timestamp) : undefined;
        return [session.id, { outcome, took, steps: agent.length }] as const;
      }),
    ).then(entries => active && setSummaries(Object.fromEntries(entries)));
    return () => {
      active = false;
    };
  }, [sessions]);

  const groups = useMemo(() => {
    const q = query.toLowerCase();
    const shown = sessions
      .filter(s => (s.title || '').toLowerCase().includes(q))
      .filter(s => {
        const kind = summaries[s.id]?.outcome;
        if (filter === 'all' || !kind) return true;
        return filter === 'chats' ? kind === 'chat' : kind !== 'chat';
      })
      .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
    const out = new Map<string, ChatSession[]>();
    for (const s of shown) {
      const g = dayGroup(s.updatedAt ?? s.createdAt);
      out.set(g, [...(out.get(g) ?? []), s]);
    }
    return [...out];
  }, [sessions, query, filter, summaries]);

  const toggle = (id: string) => setSelected(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));

  const remove = async (ids: string[]) => {
    if (!window.confirm(ids.length === 1 ? t('history_confirmDeleteOne') : t('history_confirmDelete', [String(ids.length)]))) return;
    setSelected([]);
    setManaging(false);
    for (const id of ids) await onSessionDelete(id);
  };

  const [bookmarked, setBookmarked] = useState<string[]>([]);
  const bookmark = (id: string) => {
    onSessionBookmark(id);
    setBookmarked(prev => [...prev, id]);
  };

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-col gap-3 px-4 pb-2 pt-1">
        <label className="wg-search">
          <IconSearch size={16} />
          <span className="sr-only">{t('history_search')}</span>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={t('history_search')} />
        </label>
        <div className="flex items-center gap-1.5">
          {(['all', 'tasks', 'chats'] as Filter[]).map(f => (
            <button key={f} type="button" className="wg-chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === 'all' ? t('history_filter_all') : f === 'tasks' ? t('history_filter_tasks') : t('history_filter_chats')}
            </button>
          ))}
          {sessions.length > 0 && (
            <button
              type="button"
              className="wg-btn ml-auto"
              style={{ minHeight: 28, padding: '0 8px', color: 'var(--wg-text-2)' }}
              onClick={() => {
                setManaging(m => !m);
                setSelected([]);
              }}>
              {managing ? t('history_done') : t('history_manage')}
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 px-2 pb-24">
        {groups.length === 0 ? (
          <p className="wg-meta px-4 py-10 text-center">{sessions.length > 0 ? t('history_noMatches') : t('chat_history_empty')}</p>
        ) : (
          groups.map(([group, items]) => (
            <section key={group} aria-label={group}>
              <h2 className="wg-group-label">{group}</h2>
              <ul>
                {items.map(session => {
                  const summary = summaries[session.id];
                  const tile = OUTCOME_TILE[summary?.outcome ?? 'chat'];
                  const isSelected = selected.includes(session.id);
                  return (
                    <li key={session.id} className="group relative">
                      <button
                        type="button"
                        className="wg-row"
                        aria-pressed={managing ? isSelected : undefined}
                        onClick={() => (managing ? toggle(session.id) : onSessionSelect(session.id))}>
                        {managing ? (
                          <span className="wg-tile wg-tile-lg" style={{ '--wg-tile': isSelected ? 'var(--wg-primary)' : 'var(--wg-text-4)' } as CSSProperties}>
                            {isSelected && <IconCheck size={15} />}
                          </span>
                        ) : (
                          <span className="wg-tile wg-tile-lg" style={{ '--wg-tile': tile.color } as CSSProperties}>
                            <tile.Icon size={15} />
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="wg-row-title">{session.title || t('history_untitled')}</span>
                          <span className="wg-row-sub" style={summary?.outcome === 'failed' ? { color: 'var(--wg-err)' } : undefined}>
                            {subtitle(summary)}
                          </span>
                        </span>
                        <span className="wg-meta wg-num shrink-0 group-focus-within:invisible group-hover:invisible">
                          {relativeTime(session.updatedAt ?? session.createdAt)}
                        </span>
                      </button>
                      {!managing && (
                        <span className="invisible absolute right-2 top-1/2 flex -translate-y-1/2 gap-0.5 group-focus-within:visible group-hover:visible">
                          <button type="button" className="wg-icon-btn" style={{ width: 30, height: 30 }} onClick={() => bookmark(session.id)} disabled={bookmarked.includes(session.id)} aria-label={t('chat_history_bookmark')} title={t('chat_history_bookmark')}>
                            {bookmarked.includes(session.id) ? <IconCheck size={15} /> : <IconBookmark size={15} />}
                          </button>
                          <button type="button" className="wg-icon-btn" style={{ width: 30, height: 30 }} onClick={() => void remove([session.id])} aria-label={t('chat_history_delete')} title={t('chat_history_delete')}>
                            <IconTrash size={15} />
                          </button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>

      {managing && (
        <div className="sticky bottom-0 flex items-center gap-2 border-t px-4 py-3" style={{ background: 'var(--wg-bg)', borderColor: 'var(--wg-border)' }}>
          <span className="wg-meta flex-1">{t('history_selected', [String(selected.length)])}</span>
          <button type="button" className="wg-btn wg-btn-tone wg-tone-err" disabled={selected.length === 0} onClick={() => void remove(selected)}>
            <IconTrash size={15} />
            {t('history_deleteSelected')}
          </button>
        </div>
      )}
    </div>
  );
};

export default ChatHistoryList;
