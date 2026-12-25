import type { ReactNode } from 'react';
import { t } from '@extension/i18n';
import type { ResumableTask } from '../../hooks/useAgentConnection';
import { IconResume } from '../icons';

interface SystemNoticeProps {
  children: ReactNode;
  /** Which semantic colour the notice carries. Waiting is the default. */
  tone?: 'wait' | 'err' | 'idle';
  action?: { label: string; onClick: () => void };
}

/** A status notice from the agent inside the chat. It is not an answer, so it carries no Completed/Failed badge. */
export const SystemNotice = ({ children, tone = 'wait', action }: SystemNoticeProps) => (
  <div role="status" className={`wg-callout wg-tone-${tone}`}>
    <div className="wg-callout-note">{children}</div>
    {action && (
      <div className="wg-callout-actions">
        <button type="button" className="wg-btn wg-btn-primary" onClick={action.onClick}>
          {action.label}
        </button>
      </div>
    )}
  </div>
);

interface ResumableNoticeProps {
  task: ResumableTask;
  onResume?: () => void;
  onDiscard?: () => void;
}

/** A saved task the background can continue: offered while the panel is open, never stored in the chat history. */
export const ResumableNotice = ({ task, onResume, onDiscard }: ResumableNoticeProps) => (
  <div role="status" className="wg-callout wg-tone-wait">
    <div className="wg-callout-head">
      <span className="wg-tile wg-tile-sm">
        <IconResume size={15} />
      </span>
      <span>{task.status === 'waiting_human' ? t('chat_resumable_waitingHuman') : t('chat_resumable_interrupted')}</span>
    </div>

    {task.task && <p className="wg-callout-note line-clamp-3 break-words">{task.task}</p>}
    {task.question && <p className="wg-callout-body mt-1">{task.question}</p>}

    <div className="wg-callout-actions">
      <button type="button" className="wg-btn wg-btn-primary" onClick={onResume}>
        {t('chat_buttons_resume')}
      </button>
      <button type="button" className="wg-btn wg-btn-quiet" onClick={onDiscard}>
        {t('chat_buttons_discard')}
      </button>
    </div>
  </div>
);
