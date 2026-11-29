/**
 * Research mode: a question becomes a short plan of sub-questions the user can edit, each sub-question goes to a
 * read-only worker that searches, reads several sources and saves every fact with the page's own words and address,
 * and one writer call turns those facts into a cited report. Every citation is then checked against the sources the
 * workers actually read; a citation to anything else is removed.
 *
 * The shape follows what worked elsewhere: an editable plan before anything runs (Gemini Deep Research), research in
 * parallel but writing in one pass (LangChain open_deep_research found parallel writing disjointed), and citation
 * accuracy over citation count (DeepResearch Bench).
 */
import { DEFAULT_RUN_BUDGET_TOKENS } from './dag';
import type { PlanDag } from './types';

export type ResearchDepth = 'quick' | 'standard' | 'deep';

/** How far each depth goes: sub-questions, each worker's step limit, and a rough minutes figure for the plan card. */
export const RESEARCH_DEPTHS: Record<ResearchDepth, { questions: number; steps: number; minutes: number; budgetTokens: number }> = {
  quick: { questions: 3, steps: 15, minutes: 3, budgetTokens: 600_000 },
  standard: { questions: 5, steps: 25, minutes: 8, budgetTokens: DEFAULT_RUN_BUDGET_TOKENS },
  deep: { questions: 8, steps: 40, minutes: 20, budgetTokens: 2_500_000 },
};

export function researchPlanPrompt(task: string, depth: ResearchDepth): string {
  const { questions } = RESEARCH_DEPTHS[depth];
  return [
    'Plan research for a cited report.',
    `Request: ${task}`,
    '',
    `Write at most ${questions} sub-questions that together answer the request. Each must stand on its own (name the`,
    'subject, place, dates and units from the request, since a separate researcher sees only that one question), ask for',
    'facts that can be checked on web pages, and not overlap with the others. Fewer is better when the request is narrow.',
    '',
    'Answer with JSON only: {"questions":["...","..."]}',
  ].join('\n');
}

/** The sub-questions in a planning answer, or a single question (the request itself) when none can be read. */
export function parseResearchPlan(text: string, task: string, depth: ResearchDepth): string[] {
  const max = RESEARCH_DEPTHS[depth].questions;
  try {
    const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { questions?: unknown };
    const questions = Array.isArray(parsed.questions)
      ? parsed.questions.filter((q): q is string => typeof q === 'string' && q.trim().length > 0).map(q => q.trim())
      : [];
    if (questions.length > 0) return questions.slice(0, max);
  } catch {
    /* fall through */
  }
  return [task];
}

/** One read-only worker per question; none depends on another, so they all run side by side up to the worker limit. */
export function researchDag(runId: string, task: string, questions: string[], depth: ResearchDepth): PlanDag {
  const { steps, budgetTokens } = RESEARCH_DEPTHS[depth];
  const list = questions.length > 0 ? questions : [task];
  return {
    runId,
    task,
    budgetTokens,
    nodes: list.map((question, i) => ({
      id: `q${i + 1}`,
      goal: question,
      mode: 'parallel-safe',
      dependsOn: [],
      successCriteria: 'The question is answered from saved findings, each with its quote and source address.',
      budget: { steps, tokens: Math.floor(budgetTokens / list.length) },
    })),
  };
}

/** A fact as research workers save it: `text — "quote" — url` (see `handleSaveFindings`). */
export interface SourcedFact {
  text: string;
  quote: string;
  url: string;
}

export function parseFact(line: string): SourcedFact | null {
  const match = /^([\s\S]*) — "([\s\S]*)" — (https?:\/\/\S+)$/.exec(line.trim());
  return match ? { text: match[1].trim(), quote: match[2].trim(), url: match[3].trim() } : null;
}

export function reportPrompt(task: string, answers: { question: string; answer: string }[], facts: SourcedFact[]): string {
  const sources = [...new Set(facts.map(fact => fact.url))];
  return [
    'Write a cited research report that answers the request, from the facts below and nothing else.',
    `Request: ${task}`,
    '',
    'Sources (cite them by number):',
    ...sources.map((url, i) => `[${i + 1}] ${url}`),
    '',
    'Facts, each with the words its source used:',
    ...facts.map(fact => `- ${fact.text} — "${fact.quote}" [${sources.indexOf(fact.url) + 1}]`),
    '',
    'What each researcher concluded:',
    ...answers.map(item => `- ${item.question}\n  ${item.answer}`),
    '',
    'Rules: markdown. Start with a two or three sentence summary that answers the request, then sections as needed.',
    'Every sentence that states a fact ends with its citation number(s) like [2] or [1][3], using only the numbers above.',
    'Keep values exactly as the facts give them (numbers, units, names, dates). Where sources disagree, say so and cite',
    'both. If something the request asks was not found, say so plainly. Do not add a Sources list; it is added for you.',
  ].join('\n');
}

/**
 * The report with every citation checked: a number that names no source the workers read is removed, and the Sources
 * list is written from the sources actually cited. Returns how many citations were removed.
 */
export function checkCitations(report: string, sources: string[]): { report: string; removed: number; cited: string[] } {
  let removed = 0;
  const used = new Set<number>();
  // Only one- and two-digit brackets are citations; "[2024]" in the text is a year, not a source number.
  const body = report.replace(/\[(\d{1,2})\](?!\()/g, (whole, digits: string) => {
    const n = Number(digits);
    if (n >= 1 && n <= sources.length) {
      used.add(n);
      return whole;
    }
    removed++;
    return '';
  });
  const cited = [...used].sort((a, b) => a - b).map(n => sources[n - 1]);
  const list = [...used].sort((a, b) => a - b).map(n => `[${n}] ${sources[n - 1]}`);
  return { report: list.length > 0 ? `${body.trim()}\n\n**Sources**\n\n${list.join('\n\n')}` : body.trim(), removed, cited };
}
