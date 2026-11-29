import { useState } from 'react';
import { t } from '@extension/i18n';

export type ResearchDepth = 'quick' | 'standard' | 'deep';

/** A research plan as the background proposes it (`research_plan`), waiting for the user to edit and start it. */
export interface ResearchPlan {
  runId: string;
  task: string;
  depth: ResearchDepth;
  questions: string[];
  minutes: number;
}

/** The questions WebGenie will research, one per line, editable before anything is spent on reading sources. */
export default function ResearchPlanCard({
  plan,
  onStart,
  onCancel,
}: {
  plan: ResearchPlan;
  onStart: (questions: string[], depth: ResearchDepth) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(plan.questions.join('\n'));
  const [depth, setDepth] = useState<ResearchDepth>(plan.depth);
  const questions = text.split('\n').map(line => line.trim()).filter(Boolean);
  return (
    <section className="wg-callout wg-plan" aria-labelledby="wg-plan-title">
      <h3 id="wg-plan-title" className="wg-plan-title">
        {t('research_planTitle')}
      </h3>
      <p className="wg-meta">{t('research_planHint', [String(plan.minutes)])}</p>
      <label htmlFor="wg-plan-questions" className="sr-only">
        {t('research_planTitle')}
      </label>
      <textarea id="wg-plan-questions" className="wg-plan-questions" value={text} onChange={event => setText(event.target.value)} rows={Math.min(8, Math.max(3, questions.length + 1))} />
      <div className="wg-plan-bar">
        <label htmlFor="wg-plan-depth" className="sr-only">
          {t('research_depth')}
        </label>
        <select id="wg-plan-depth" className="wg-mode" value={depth} onChange={event => setDepth(event.target.value as ResearchDepth)}>
          <option value="quick">{t('research_depth_quick')}</option>
          <option value="standard">{t('research_depth_standard')}</option>
          <option value="deep">{t('research_depth_deep')}</option>
        </select>
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" className="wg-btn wg-btn-quiet" onClick={onCancel}>
            {t('research_cancel')}
          </button>
          <button type="button" className="wg-btn wg-btn-primary" disabled={questions.length === 0} onClick={() => onStart(questions, depth)}>
            {t('research_start')}
          </button>
        </div>
      </div>
    </section>
  );
}
