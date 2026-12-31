import { useEffect, useRef, useState } from 'react';
import { t } from '@extension/i18n';
import { IconClose, IconPlus } from './icons';

export type ResearchDepth = 'quick' | 'standard' | 'deep';

/** A research plan as the background proposes it (`research_plan`), waiting for the user to edit and start it. */
export interface ResearchPlan {
  runId: string;
  task: string;
  depth: ResearchDepth;
  questions: string[];
  minutes: number;
}

// ponytail: mirrors RESEARCH_DEPTHS in chrome-extension/src/background/agent/orchestration/research.ts; move it to a
// shared package if those numbers start changing often.
const DEPTHS: { id: ResearchDepth; label: () => string; minutes: number; questions: number }[] = [
  { id: 'quick', label: () => t('research_depthQuick'), minutes: 4, questions: 4 },
  { id: 'standard', label: () => t('research_depthStandard'), minutes: 10, questions: 6 },
  { id: 'deep', label: () => t('research_depthDeep'), minutes: 25, questions: 10 },
];

/** The questions WebGenie will research, editable before anything is spent on reading sources. */
export default function ResearchPlanCard({
  plan,
  onStart,
  onCancel,
  onChange,
}: {
  plan: ResearchPlan;
  onStart: (questions: string[], depth: ResearchDepth) => void;
  onCancel: () => void;
  /** Every edit, so the plan is as the user left it after a look at another chat or the history. */
  onChange: (plan: ResearchPlan) => void;
}) {
  const [rows, setRows] = useState(plan.questions.length > 0 ? plan.questions : ['']);
  const [depth, setDepth] = useState<ResearchDepth>(plan.depth);
  const questions = rows.map(q => q.trim()).filter(Boolean);
  // The background researches at most this many and drops the rest without a word, so the plan never offers more.
  const max = DEPTHS.find(d => d.id === depth)?.questions ?? rows.length;
  const tooMany = questions.length > max;
  const saveRef = useRef(onChange);
  saveRef.current = onChange;
  useEffect(() => {
    if (rows !== plan.questions || depth !== plan.depth) saveRef.current({ ...plan, questions: rows, depth });
    // Only an edit saves; the plan it was saved into comes back as `plan`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, depth]);
  const listRef = useRef<HTMLOListElement>(null);
  const addRow = () => {
    setRows(prev => [...prev, '']);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLTextAreaElement>('li:last-child textarea')?.focus());
  };
  const setRow = (i: number, value: string) => setRows(prev => prev.map((q, j) => (j === i ? value : q)));

  return (
    <section className="wg-plan" aria-labelledby="wg-plan-title">
      <h3 id="wg-plan-title" className="wg-plan-title">
        {t('research_planTitle')}
      </h3>
      <ol className="wg-plan-questions" ref={listRef}>
        {rows.map((q, i) => (
          <li key={i} className="wg-plan-q">
            <span className="wg-plan-n">{i + 1}</span>
            <label htmlFor={`wg-q-${i}`} className="sr-only">
              {t('research_question', [String(i + 1)])}
            </label>
            <textarea
              id={`wg-q-${i}`}
              rows={1}
              value={q}
              onChange={e => setRow(i, e.target.value.replace(/\n/g, ' '))}
              onKeyDown={e => e.key === 'Enter' && !e.nativeEvent.isComposing && e.preventDefault()}
            />
            <button
              type="button"
              className="wg-icon-btn"
              style={{ width: 26, height: 26 }}
              onClick={() => setRows(prev => prev.filter((_, j) => j !== i))}
              aria-label={t('research_removeQuestion', [String(i + 1)])}>
              <IconClose size={13} />
            </button>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="wg-btn self-start"
        style={{ minHeight: 30, padding: '0 8px', color: 'var(--wg-primary-ink)' }}
        disabled={rows.length >= max}
        onClick={addRow}>
        <IconPlus size={14} />
        {t('research_addQuestion')}
      </button>

      <div className="wg-seg" role="radiogroup" aria-label={t('research_depth')}>
        {DEPTHS.map(d => (
          <button key={d.id} type="button" role="radio" aria-checked={depth === d.id} onClick={() => setDepth(d.id)}>
            {d.label()}
            <small>{t('research_minutes', [String(d.minutes)])}</small>
          </button>
        ))}
      </div>

      <p role="status" className="wg-callout-note empty:hidden">
        {tooMany && t('research_tooMany', [String(max), String(questions.length - max)])}
      </p>

      <div className="wg-plan-bar">
        <button type="button" className="wg-btn wg-btn-quiet" onClick={onCancel}>
          {t('research_cancel')}
        </button>
        <button type="button" className="wg-btn wg-btn-primary flex-1" disabled={questions.length === 0 || tooMany} onClick={() => onStart(questions, depth)}>
          {t('research_startResearch')}
        </button>
      </div>
    </section>
  );
}
