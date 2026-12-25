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
import { parseJsonObject } from './json';

export type ResearchDepth = 'quick' | 'standard' | 'deep';

/**
 * How far each depth goes: sub-questions, each worker's step limit, the independent sites each worker's findings must
 * come from, the report's length target, and a rough minutes figure for the plan card. The first depths were too small
 * for a report anyone would call detailed (3-5 questions, two sources, a page of text).
 */
export const RESEARCH_DEPTHS: Record<
  ResearchDepth,
  { questions: number; steps: number; sources: number; words: string; minutes: number; budgetTokens: number }
> = {
  quick: { questions: 4, steps: 20, sources: 2, words: '600 to 1,000', minutes: 4, budgetTokens: 1_000_000 },
  standard: { questions: 6, steps: 35, sources: 3, words: '1,200 to 2,000', minutes: 10, budgetTokens: Math.max(DEFAULT_RUN_BUDGET_TOKENS, 2_500_000) },
  deep: { questions: 10, steps: 50, sources: 4, words: '2,500 to 4,000', minutes: 25, budgetTokens: 5_000_000 },
};

export function researchPlanPrompt(task: string, depth: ResearchDepth): string {
  const { questions } = RESEARCH_DEPTHS[depth];
  return [
    'Plan research for a cited report.',
    `Request: ${task}`,
    '',
    `Write up to ${questions} sub-questions that together answer the request in depth: the main facts, the background and`,
    'causes, the numbers and dates, the people and organisations involved, different viewpoints, and what happens next.',
    'Each must stand on its own (name the subject, place, dates and units from the request, since a separate researcher',
    'sees only that one question), ask for facts that can be checked on web pages, and not overlap with the others. Use',
    'fewer only when the request is a single narrow fact.',
    '',
    'Answer with JSON only: {"questions":["...","..."]}',
  ].join('\n');
}

/** The sub-questions in a planning answer, or a single question (the request itself) when none can be read. */
export function parseResearchPlan(text: string, task: string, depth: ResearchDepth): string[] {
  const max = RESEARCH_DEPTHS[depth].questions;
  const parsed = parseJsonObject(text);
  const questions = Array.isArray(parsed?.questions)
    ? parsed.questions.filter((q): q is string => typeof q === 'string' && q.trim().length > 0).map(q => q.trim())
    : [];
  return questions.length > 0 ? questions.slice(0, max) : [task];
}

/** One read-only worker per question; none depends on another, so they all run side by side up to the worker limit. */
export function researchDag(runId: string, task: string, questions: string[], depth: ResearchDepth): PlanDag {
  const { steps, budgetTokens } = RESEARCH_DEPTHS[depth];
  const list = questions.length > 0 ? questions : [task];
  return {
    runId,
    task,
    budgetTokens,
    research: depth,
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

export function reportPrompt(task: string, answers: { question: string; answer: string }[], facts: SourcedFact[], depth: ResearchDepth = 'standard'): string {
  const sources = [...new Set(facts.map(fact => fact.url))];
  return [
    'Write a detailed, cited research report that answers the request, from the facts below and nothing else.',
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
    'Rules: markdown. Structure:',
    '1. A title, then a summary of four to six sentences that answers the request.',
    '2. One section per research question above, with a heading of its own: several paragraphs that explain the facts,',
    '   how they connect, the background and the numbers, not a list of one-liners. Use a table where values compare.',
    '3. A section on where sources agree, where they disagree, and what remains uncertain.',
    '4. Key takeaways: five to eight bullets.',
    `Use every relevant fact above; aim for ${RESEARCH_DEPTHS[depth].words} words, shorter only if the facts run out.`,
    'Every sentence that states a fact ends with its citation number(s) like [2] or [1][3], using only the numbers above.',
    'Keep values exactly as the facts give them (numbers, units, names, dates). Where sources disagree, say so and cite',
    'both. If something the request asks was not found, say so plainly. Never claim sources, data feeds or methods beyond',
    'the sources listed. Do not add a Sources list; it is added for you.',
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
  const body = report.replace(/\[(\d{1,2}(?:\s*[,;]\s*\d{1,2})*)\](?!\()/g, (_whole, group: string) =>
    group
      .split(/\s*[,;]\s*/)
      .map(Number)
      .filter(n => {
        const known = n >= 1 && n <= sources.length;
        if (known) used.add(n);
        else removed++;
        return known;
      })
      .map(n => `[${n}]`)
      .join(''),
  );
  const cited = [...used].sort((a, b) => a - b).map(n => sources[n - 1]);
  const list = [...used].sort((a, b) => a - b).map(n => `[${n}] ${sources[n - 1]}`);
  return { report: list.length > 0 ? `${body.trim()}\n\n**Sources**\n\n${list.join('\n\n')}` : body.trim(), removed, cited };
}
