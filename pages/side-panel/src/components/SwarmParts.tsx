import { memo } from 'react';
import { t } from '@extension/i18n';
import { IconAlert, IconCheck, IconQuestion } from './icons';

/** One part of a split task, as the background reports it (`swarm_plan`, then `swarm_event`). */
export interface SwarmPart {
  id: string;
  label: string;
  goal: string;
  status: 'waiting' | 'working' | 'asking' | 'done' | 'failed';
  detail: string;
}

export type { TaskMode } from '@extension/storage';

const TONE: Record<SwarmPart['status'], string> = { waiting: 'idle', working: 'accent', asking: 'wait', done: 'ok', failed: 'err' };

const Status = ({ status }: { status: SwarmPart['status'] }) => {
  if (status === 'done') return <><IconCheck size={13} />{t('swarm_status_done')}</>;
  if (status === 'failed') return <><IconAlert size={13} />{t('swarm_status_failed')}</>;
  if (status === 'asking') return <><IconQuestion size={13} />{t('header_needsYou')}</>;
  if (status === 'working') return <>{t('trail_running')}</>;
  return <>{t('swarm_status_waiting')}</>;
};

/** The parts of a split task: one card each, with what it is doing now and how it ended. */
function SwarmParts({ parts }: { parts: SwarmPart[] }) {
  if (parts.length === 0) return null;
  return (
    <section className="wg-parts" aria-label={t('swarm_parts')}>
      {parts.map(part => (
        <div key={part.id} className={`wg-part wg-tone-${TONE[part.status]}`}>
          <div className="wg-part-top">
            <span className="wg-fav" style={{ width: 22, height: 22, fontSize: 11, borderRadius: 6 }}>
              {part.label.trim()[0] ?? '•'}
            </span>
            <span className="min-w-0 flex-1">
              <span className="wg-part-label">{part.label}</span>
              <span className="wg-part-detail" title={part.goal}>
                {part.detail || part.goal}
              </span>
            </span>
            <span className="wg-part-status">
              <Status status={part.status} />
            </span>
          </div>
          <span className={`wg-bar ${part.status === 'working' ? 'wg-bar-run' : part.status === 'done' ? 'wg-bar-ok' : ''}`}>
            <span style={part.status === 'waiting' || part.status === 'asking' || part.status === 'failed' ? { width: 0 } : undefined} />
          </span>
        </div>
      ))}
    </section>
  );
}

export default memo(SwarmParts);
