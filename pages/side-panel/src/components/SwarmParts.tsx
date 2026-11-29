import { memo } from 'react';
import { t } from '@extension/i18n';

/** One part of a split task, as the background reports it (`swarm_plan`, then `swarm_event`). */
export interface SwarmPart {
  id: string;
  label: string;
  goal: string;
  status: 'waiting' | 'working' | 'asking' | 'done' | 'failed';
  detail: string;
}

export type TaskMode = 'normal' | 'auto' | 'swarm' | 'research';

const TONE: Record<SwarmPart['status'], string> = { waiting: 'idle', working: 'accent', asking: 'wait', done: 'ok', failed: 'err' };

/** The parts of a split task: which site each works on and what it is doing now. */
function SwarmParts({ parts }: { parts: SwarmPart[] }) {
  if (parts.length === 0) return null;
  return (
    <section className="wg-parts" aria-label={t('swarm_parts')}>
      {parts.map(part => (
        <div key={part.id} className="wg-part" data-tone={TONE[part.status]}>
          <span className="wg-part-dot" aria-hidden="true" />
          <span className="wg-part-label">{part.label}</span>
          <span className="wg-part-detail" title={part.goal}>
            {part.detail || part.goal}
          </span>
        </div>
      ))}
    </section>
  );
}

export default memo(SwarmParts);
