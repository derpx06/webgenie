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

/** The parts of a split task, as compact rows of one card: the part, what it is doing now, and how it ended. */
function SwarmParts({ parts }: { parts: SwarmPart[] }) {
  if (parts.length === 0) return null;
  return (
    <section className="wg-parts" aria-label={t('swarm_parts')}>
      {parts.map((part, i) => {
        const busy = part.status === 'working' || part.status === 'asking';
        return (
          <div key={part.id} className={`wg-part wg-tone-${TONE[part.status]}`} title={part.goal}>
            <span className="wg-part-num">{i + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="wg-part-label">{part.goal || part.label}</span>
              {busy && part.detail && <span className="wg-part-detail">{part.detail}</span>}
            </span>
            <span className="wg-part-status">
              <Status status={part.status} />
            </span>
            {part.status === 'working' && <span className="wg-part-line" aria-hidden="true" />}
          </div>
        );
      })}
    </section>
  );
}

export default memo(SwarmParts);
