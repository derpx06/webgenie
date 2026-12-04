import { useState } from 'react';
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
const DEPTHS: { id: ResearchDepth; label: () => string; minutes: number }[] = [
  { id: 'quick', label: () => t('research_depthQuick'), minutes: 4 },
  { id: 'standard', label: () => t('research_depthStandard'), minutes: 10 },
  { id: 'deep', label: () => t('research_depthDeep'), minutes: 25 },
];

/** The questions WebGenie will research, editable before anything is spent on reading sources. */
export default function ResearchPlanCard({
  plan,
  onStart,
  onCancel,
}: {
  plan: ResearchPlan;
  onStart: (questions: string[], depth: ResearchDepth) => void;
  onCancel: () => void;
}) {
  const [rows, setRows] = useState(plan.questions.length > 0 ? plan.questions : ['']);
  const [depth, setDepth] = useState<ResearchDepth>(plan.depth);
  const questions = rows.map(q => q.trim()).filter(Boolean);
  const setRow = (i: number, value: string) => setRows(prev => prev.map((q, j) => (j === i ? value : q)));

  return (
    <section className="wg-plan" aria-labelledby="wg-plan-title">
      <h3 id="wg-plan-title" className="wg-plan-title">
        {t('research_planTitle')}
      </h3>
      <ol className="wg-plan-questions">
        {rows.map((q, i) => (
          <li key={i} className="wg-plan-q">
            <span className="wg-plan-n">{i + 1}</span>
            <label htmlFor={`wg-q-${i}`} className="sr-only">
              {t('research_question', [String(i + 1)])}
            </label>
            <input id={`wg-q-${i}`} value={q} onChange={e => setRow(i, e.target.value)} />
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
        onClick={() => setRows(prev => [...prev, ''])}>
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

      <div className="wg-plan-bar">
        <button type="button" className="wg-btn wg-btn-quiet" onClick={onCancel}>
          {t('research_cancel')}
        </button>
        <button type="button" className="wg-btn wg-btn-primary flex-1" disabled={questions.length === 0} onClick={() => onStart(questions, depth)}>
          {t('research_startResearch')}
        </button>
      </div>
    </section>
  );
}
