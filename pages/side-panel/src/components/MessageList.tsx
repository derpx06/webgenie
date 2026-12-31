import type { Message } from '@extension/storage';
import { Actors } from '@extension/storage';
import { memo, useState } from 'react';
import { t } from '@extension/i18n';
import { AnswerRow } from './message-list/AnswerRow';
import { ThinkBlock } from './message-list/ThinkBlock';
import { HITLBlock } from './message-list/HITLBlock';
import SwarmParts, { type SwarmPart } from './SwarmParts';
import { ResumableNotice, SystemNotice } from './message-list/SystemNotice';
import type { ResumableTask } from '../hooks/useAgentConnection';
import type { TaskPhase } from '../types/event';
import { IconAlert, IconCancel, IconCheck, IconChevron, IconPause, IconQuestion } from './icons';
import { duration } from './time';

export const PROGRESS_MARKER = 'Showing progress...';

interface MessageListProps {
  messages: Message[];
  /** The parts of the newest request, when it was split. */
  swarmParts?: SwarmPart[];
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

/** `continued`: a message sent while it ran took it over. `unfinished`: it was interrupted, so no outcome was recorded. */
type RunStatus = 'running' | 'waiting' | 'paused' | 'success' | 'cancelled' | 'failed' | 'continued' | 'unfinished';

const RUN_TONE: Record<RunStatus, string> = {
  running: 'wg-tone-accent',
  waiting: 'wg-tone-wait',
  paused: 'wg-tone-wait',
  success: 'wg-tone-ok',
  cancelled: 'wg-tone-idle',
  failed: 'wg-tone-err',
  continued: 'wg-tone-idle',
  unfinished: 'wg-tone-idle',
};

const RUN_LABEL: Record<RunStatus, () => string> = {
  running: () => t('trail_running'),
  waiting: () => t('status_phase_waitingHuman'),
  paused: () => t('status_phase_paused'),
  success: () => t('trail_done'),
  cancelled: () => t('trail_cancelled'),
  failed: () => t('trail_failed'),
  continued: () => t('trail_continued'),
  unfinished: () => t('trail_unfinished'),
};

const RunIcon = ({ status }: { status: RunStatus }) => {
  if (status === 'running') return <span className="wg-spinner" aria-hidden="true" />;
  if (status === 'waiting') return <IconQuestion size={15} style={{ color: 'var(--wg-primary-ink)' }} />;
  if (status === 'paused') return <IconPause size={14} />;
  if (status === 'success') return <span className="wg-check"><IconCheck size={11} /></span>;
  if (status === 'continued') return <IconChevron size={15} />;
  if (status === 'cancelled' || status === 'unfinished') return <IconCancel size={15} />;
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

/** The request a run is working on: a cycle that follows a question holds the answer to it, not a request. */
const requestOf = (cycles: Cycle[], index: number): string => {
  let i = index;
  while (i > 0 && cycles[i - 1].blocks.some(b => b.actor === Actors.HITL)) i--;
  return cycles[i].userMessage?.content ?? '';
};

export default memo(function MessageList({
  messages,
  swarmParts = [],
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

        // Only the messages that end a task record how it ended; steps carry the same fields and say nothing.
        const ends = cycle.blocks.filter(b => b.actor === Actors.SYSTEM).flatMap(b => b.messages);
        const isCancelled = ends.some(m => m.isCancelled);
        const isFailed = ends.some(m => m.isFailed);
        const isDone = ends.some(m => m.isFailed === false);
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
                  : isDone
                    ? 'success'
                    : isLastCycle
                      ? 'unfinished'
                      : 'continued';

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
              <div className="wg-user-msg">{cycle.userMessage.content}</div>
            )}
            {isLastCycle && <SwarmParts parts={swarmParts} />}

            {/* From sending until the first step or part arrives, which takes a model call. */}
            {isRunning && cycle.blocks.length === 0 && swarmParts.length === 0 && (
              <div className="wg-run-head wg-run-live wg-tone-accent" style={{ cursor: 'default' }}>
                <RunIcon status="running" />
                <span className="wg-run-title">{runPhase === 'idle' || runPhase === 'starting' ? t('status_phase_starting') : t('trail_running')}</span>
              </div>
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
                    {stepCount > 0 && (
                      <span className="wg-num">
                        {stepCount === 1 ? t('trail_stepOne') : t('trail_steps', [String(stepCount)])}
                      </span>
                    )}
                    {stepCount > 0 && <IconChevron size={14} className={`wg-caret ${isOpen ? 'wg-caret-open' : ''}`} />}
                  </span>
                  <span className="sr-only">{isOpen ? t('trail_detailsHide') : t('trail_detailsShow')}</span>
                </button>

                {isOpen && stepCount > 0 && (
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
              // The run's own line already says that it was stopped.
              block.actor === Actors.SYSTEM && agentBlocks.length > 0 && block.messages.every(m => m.isCancelled && m.content === t('exec_task_cancel')) ? null : block.actor === Actors.SYSTEM ? (
                <AnswerRow
                  key={bIdx}
                  messages={block.messages}
                  since={cycle.userMessage?.timestamp}
                  until={cycles[cIdx + 1]?.userMessage?.timestamp}
                  onFollowUp={isLastCycle && !isTaskRunning ? onOptionSelect : undefined}
                  // An attached file or the text of a mentioned tab is not kept with the chat, so a request that had one cannot be sent again as it was.
                  onRetry={
                    isLastCycle && !isTaskRunning && onOptionSelect && !/📎 |(?:^|\s)@\S/.test(requestOf(cycles, cIdx))
                      ? () => onOptionSelect(requestOf(cycles, cIdx))
                      : undefined
                  }
                />
              ) : (
                <HITLBlock
                  key={bIdx}
                  messages={block.messages}
                  onOptionSelect={onOptionSelect}
                  answered={bIdx !== openQuestionIdx}
                  // The reply opens the next cycle and belongs to the newest question of this one.
                  answer={bIdx === resultBlocks.map(b => b.actor).lastIndexOf(Actors.HITL) ? cycles[cIdx + 1]?.userMessage?.content : undefined}
                  open={bIdx === openQuestionIdx && runPhase === 'waiting_human'}
                />
              ),
            )}
          </div>
        );
      })}

      {/* Transient status, not stored in the chat history: why it stopped and what happens next. */}
      {pausedReason && (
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
