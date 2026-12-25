import React from 'react';
import { Actors, type Message } from '@extension/storage';
import { t } from '@extension/i18n';
import { PROGRESS_MARKER } from '../MessageList';
import { IconAlert, IconCheck, IconChevron } from '../icons';
import { duration } from '../time';

interface ThinkBlockProps {
  actor: Actors;
  messages: Message[];
  isActive: boolean;
}

// A host needs a letters-only ending that is not a file's, so "12.99" and "report.pdf" are not sites.
const HOST = /(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?!(?:pdf|docx?|xlsx?|pptx?|csv|txt|md|json|xml|html?|js|ts|png|jpe?g|gif|webp|svg|zip|mp[34])\b)[a-z]{2,})\b/i;
const extractDomain = (text: string): string | null => text.match(HOST)?.[1] ?? null;

interface DeduplicatedStep {
  content: string;
  timestamp: number;
  count: number;
  isWarning: boolean;
  isLive: boolean;
}

/** The same step said again, whatever its case and punctuation. Letters and digits of any script count: "page 3" is not "page 4". */
const NOT_TEXT = new RegExp('[^\\p{L}\\p{N}]', 'gu');
const plain = (text: string) => text.toLowerCase().replace(NOT_TEXT, '') || text;

/** What went wrong; the rest of a refusal is advice written for the model. */
const firstSentence = (text: string) => text.match(/^[^]{20,}?[.!?。！？](?=\s|$)/)?.[0] ?? text;

const deduplicateSteps = (stepsList: Message[], isPhaseActive: boolean): DeduplicatedStep[] => {
  const deduped: DeduplicatedStep[] = [];

  stepsList.forEach((step, index) => {
    const isLast = index === stepsList.length - 1;
    const isStepLive = isPhaseActive && isLast;

    const isWarning = !!step.isFailed;

    if (deduped.length > 0 && plain(deduped[deduped.length - 1].content) === plain(step.content) && !isStepLive) {
      deduped[deduped.length - 1].count += 1;
      // Keep the latest timestamp
      deduped[deduped.length - 1].timestamp = step.timestamp;
      // If any instance is warning, mark it
      if (isWarning) deduped[deduped.length - 1].isWarning = true;
    } else {
      deduped.push({
        content: step.content,
        timestamp: step.timestamp,
        count: 1,
        isWarning,
        isLive: isStepLive,
      });
    }
  });

  return deduped;
};

const StepMark = ({ step }: { step: DeduplicatedStep }) => (
  <span className="wg-step-mark">
    {step.isLive ? (
      <span className="wg-spinner" />
    ) : step.isWarning ? (
      <IconAlert size={15} style={{ color: 'var(--wg-primary-ink)' }} />
    ) : (
      <span className="wg-check">
        <IconCheck size={11} />
      </span>
    )}
  </span>
);

/**
 * One phase of a run — the planner thinking, or the navigator acting — as a rail of
 * steps. Collapsed by default once it is over, so a finished run reads as a summary
 * line and the detail is one click away.
 */
export const ThinkBlock: React.FC<ThinkBlockProps> = ({ actor, messages, isActive }) => {
  const isPlanner = actor === Actors.PLANNER;
  const steps = messages.filter(m => m.content !== PROGRESS_MARKER);

  const headerDomain = steps.map(s => extractDomain(s.content)).find(d => d !== null);

  const dedupedSteps = deduplicateSteps(steps, isActive);

  // Open by default: the run card above is the disclosure level, so once it is open the
  // trail has to be readable without another click. The toggle is still there to fold a
  // long phase away by hand.
  const [isExpanded, setIsExpanded] = React.useState(true);

  if (steps.length === 0) return null;

  const name = isPlanner ? t('trail_phase_planning') : t('trail_phase_acting');

  return (
    <div className={`wg-phase ${isActive ? 'wg-tone-accent' : 'wg-tone-idle'}`}>
      <button
        type="button"
        className="wg-phase-head"
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded(v => !v)}>
        <span className="wg-phase-name">{name}</span>
        {headerDomain && (
          <span className="wg-phase-host">
            <span className="wg-fav">{headerDomain[0]}</span>
            {headerDomain}
          </span>
        )}
        <span className="wg-run-sub">
          <span className="wg-num">
            {steps.length === 1 ? t('trail_stepOne') : t('trail_steps', [String(steps.length)])}
          </span>
          <IconChevron size={14} className={`wg-caret ${isExpanded ? 'wg-caret-open' : ''}`} />
        </span>
        <span className="sr-only">{isExpanded ? t('trail_detailsHide') : t('trail_detailsShow')}</span>
      </button>

      {isExpanded && (
        <ol className="wg-steps">
          {dedupedSteps.map((step, i) => (
            <li
              key={i}
              className={`wg-step ${step.isLive ? 'wg-step-live wg-tone-accent' : step.isWarning ? 'wg-tone-wait' : 'wg-tone-ok'}`}>
              <StepMark step={step} />
              <span className="wg-step-text" title={step.isWarning ? step.content : undefined}>
                {step.isWarning ? firstSentence(step.content) : step.content}
                {step.count > 1 && <span className="wg-step-badge wg-num">×{step.count}</span>}
              </span>
              {!step.isLive && dedupedSteps[i + 1] && (
                <span className="wg-step-time">{duration(dedupedSteps[i + 1].timestamp - step.timestamp)}</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
};
