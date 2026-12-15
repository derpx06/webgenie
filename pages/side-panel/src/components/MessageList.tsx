import type { Message } from '@extension/storage';
import { Actors } from '@extension/storage';
import { memo, useState } from 'react';
import { t } from '@extension/i18n';
import { AnswerRow } from './message-list/AnswerRow';
import { ThinkBlock } from './message-list/ThinkBlock';
import { HITLBlock } from './message-list/HITLBlock';
import { ResumableNotice, SystemNotice } from './message-list/SystemNotice';
import type { ResumableTask } from '../hooks/useAgentConnection';
import type { TaskPhase } from '../types/event';
import { IconAlert, IconCancel, IconCheck, IconChevron, IconPause, IconQuestion } from './icons';
import { duration } from './time';

export const PROGRESS_MARKER = 'Showing progress...';

interface MessageListProps {
  messages: Message[];
  onOptionSelect?: (text: string, displayText?: string, secrets?: string[]) => void;
  isTaskRunning?: boolean;
  /** The live phase, so the newest run card can say "waiting" or "paused" rather than guessing. */
  runPhase?: TaskPhase;
  /** Why the running task is paused (a task.pause event's details), or null. */
  pausedReason?: string | null;
  resumableTask?: ResumableTask | null;
  onResumeSavedTask?: () => void;
  onDiscardSavedTask?: () => void;
}

type RunStatus = 'running' | 'waiting' | 'paused' | 'success' | 'cancelled' | 'failed';

const RUN_TONE: Record<RunStatus, string> = {
  running: 'wg-tone-accent',
  waiting: 'wg-tone-wait',
  paused: 'wg-tone-wait',
  success: 'wg-tone-ok',
  cancelled: 'wg-tone-idle',
  failed: 'wg-tone-err',
};

const RUN_LABEL: Record<RunStatus, () => string> = {
  running: () => t('trail_running'),
  waiting: () => t('status_phase_waitingHuman'),
  paused: () => t('status_phase_paused'),
  success: () => t('trail_done'),
  cancelled: () => t('trail_cancelled'),
  failed: () => t('trail_failed'),
};

const RunIcon = ({ status }: { status: RunStatus }) => {
  if (status === 'running') return <span className="wg-spinner" aria-hidden="true" />;
  if (status === 'waiting') return <IconQuestion size={15} style={{ color: 'var(--wg-primary-ink)' }} />;
  if (status === 'paused') return <IconPause size={14} />;
  if (status === 'success') return <span className="wg-check"><IconCheck size={11} /></span>;
  if (status === 'cancelled') return <IconCancel size={15} />;
  return <IconAlert size={15} style={{ color: 'var(--wg-err)' }} />;
};

type MessageBlock = { actor: Actors; messages: Message[] };
type Cycle = { userMessage: Message | null; blocks: MessageBlock[] };

/** Groups the flat message log into one card per task, each holding its actor blocks in order. */
const toCycles = (messages: Message[]): Cycle[] => {
  const cycles: Cycle[] = [];
  let current: Cycle = { userMessage: null, blocks: [] };
  let block: MessageBlock | null = null;

  const closeBlock = () => {
    if (block) current.blocks.push(block);
    block = null;
  };

  for (const msg of messages) {
    if (msg.actor === Actors.USER) {
      closeBlock();
      if (current.userMessage || current.blocks.length > 0) cycles.push(current);
      current = { userMessage: msg, blocks: [] };
    } else if (!block || block.actor !== msg.actor) {
      closeBlock();
      block = { actor: msg.actor, messages: [msg] };
    } else {
      block.messages.push(msg);
    }
  }

  closeBlock();
  if (current.userMessage || current.blocks.length > 0) cycles.push(current);
  return cycles;
};

export default memo(function MessageList({
  messages,
  onOptionSelect,
  isTaskRunning = false,
  runPhase = 'idle',
  pausedReason = null,
  resumableTask = null,
  onResumeSavedTask,
  onDiscardSavedTask,
}: MessageListProps) {
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const cycles = toCycles(messages);

  return (
    <div className="wg-trail">
      {cycles.map((cycle, cIdx) => {
        const isLastCycle = cIdx === cycles.length - 1;

        const agentBlocks = cycle.blocks.filter(
          b => b.actor === Actors.PLANNER || b.actor === Actors.NAVIGATOR || b.actor === Actors.VALIDATOR,
        );
        const resultBlocks = cycle.blocks.filter(b => b.actor === Actors.SYSTEM || b.actor === Actors.HITL);
        // Every cycle but the last is followed by a user message, which answers its questions; only the
        // newest question of the last cycle is still open.
        const openQuestionIdx = isLastCycle ? resultBlocks.map(b => b.actor).lastIndexOf(Actors.HITL) : -1;

        const isCancelled = cycle.blocks.some(b => b.messages.some(m => m.isCancelled));
        const isFailed = cycle.blocks.some(b => b.messages.some(m => m.isFailed));
        // Only the newest run can still be live, and the live phase decides what it is doing.
        const isLive = isLastCycle && (isTaskRunning || runPhase === 'waiting_human' || runPhase === 'paused');
        const isRunning = isLive && isTaskRunning && runPhase !== 'paused';

        const status: RunStatus = isCancelled
          ? 'cancelled'
          : isFailed
            ? 'failed'
            : isLive && runPhase === 'waiting_human'
              ? 'waiting'
              : isLive && runPhase === 'paused'
                ? 'paused'
                : isRunning
                  ? 'running'
                  : 'success';

        const stepCount = agentBlocks.reduce(
          (sum, b) => sum + b.messages.filter(m => m.content !== PROGRESS_MARKER).length,
          0,
        );

        const agentTimes = agentBlocks.flatMap(b => b.messages.map(m => m.timestamp));
        const lastTime = Math.max(...cycle.blocks.flatMap(b => b.messages.map(m => m.timestamp)));
        const took = agentTimes.length > 0 ? duration(lastTime - Math.min(...agentTimes)) : '';
        const title = status === 'success' && took ? t('trail_doneIn', [took]) : RUN_LABEL[status]();

        // A run that is still going is open; a finished one collapses to its summary line.
        const isOpen = expanded[cIdx] ?? isLive;

        return (
          <div key={cIdx} className="wg-turn">
            {cycle.userMessage && (
              <>
                <div className="wg-user-msg">{cycle.userMessage.content}</div>
              </>
            )}

            {agentBlocks.length > 0 && (
              <section className={`wg-run ${RUN_TONE[status]} ${status === 'running' ? 'wg-run-live' : ''}`}>
                <button
                  type="button"
                  className="wg-run-head"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded(prev => ({ ...prev, [cIdx]: !isOpen }))}>
                  <RunIcon status={status} />
                  <span className="wg-run-title">{title}</span>
                  <span className="wg-run-sub">
                    <span className="wg-num">
                      {stepCount === 1 ? t('trail_stepOne') : t('trail_steps', [String(stepCount)])}
                    </span>
                    <IconChevron size={14} className={`wg-caret ${isOpen ? 'wg-caret-open' : ''}`} />
                  </span>
                  <span className="sr-only">{isOpen ? t('trail_detailsHide') : t('trail_detailsShow')}</span>
                </button>

                {isOpen && (
                  <div className="wg-run-body">
                    {agentBlocks.map((block, bIdx) => (
                      <ThinkBlock
                        key={bIdx}
                        actor={block.actor}
                        messages={block.messages}
                        isActive={isRunning && bIdx === agentBlocks.length - 1}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}

            {resultBlocks.map((block, bIdx) =>
              block.actor === Actors.SYSTEM ? (
                <AnswerRow
                  key={bIdx}
                  messages={block.messages}
                  since={cycle.userMessage?.timestamp}
                  until={cycles[cIdx + 1]?.userMessage?.timestamp}
                  onFollowUp={isLastCycle && !isTaskRunning ? onOptionSelect : undefined}
                />
              ) : (
                <HITLBlock
                  key={bIdx}
                  messages={block.messages}
                  onOptionSelect={onOptionSelect}
                  answered={bIdx !== openQuestionIdx}
                />
              ),
            )}
          </div>
        );
      })}

      {/* Transient status, not stored in the chat history. The status bar carries the paused
          reason while a task is live; this covers a pause with no run card to attach it to. */}
      {pausedReason && !isTaskRunning && (
        <SystemNotice tone="wait">
          <p>{pausedReason}</p>
        </SystemNotice>
      )}
      {resumableTask && (
        <ResumableNotice
          task={resumableTask}
          onResume={onResumeSavedTask}
          onDiscard={onDiscardSavedTask}
        />
      )}
    </div>
  );
});
