/**
 * Turns a task into a plan graph with one model call, before any page is opened. The call is asked to split only what
 * really splits — parts that can be worked on in separate tabs without one waiting on the other — and to answer with a
 * single part otherwise. Anything unusable (bad JSON, a cycle, a part that depends on nothing existing) falls back to
 * the single-node plan, which is today's ordinary path, so a decomposition that goes wrong costs one call and nothing
 * else.
 */
import { createLogger } from '@src/background/log';
import { DEFAULT_NODE_BUDGET, DEFAULT_RUN_BUDGET_TOKENS, singleNodeDag, validateDag } from './dag';
import type { AskFn, NodeMode, PlanDag, PlanNode } from './types';
import { DECOMPOSE_SHAPE, parseJsonObject } from './json';

const logger = createLogger('Decompose');

export const MAX_PLAN_NODES = 8;

export function decomposePrompt(task: string, startUrl?: string): string {
  return [
    'Split a browsing task into parts that can be worked on at the same time, each in its own browser tab.',
    `Task: ${task}`,
    startUrl ? `The browser is on: ${startUrl}` : '',
    '',
    'Rules:',
    '- Split only what genuinely runs side by side, for example several independent lookups, each on its own page.',
    '- A part that needs another part\'s answer lists that part in dependsOn.',
    '- mode is "serial" for a part that must have the browser to itself (signing in, anything that buys or changes an',
    '  account, anything that depends on where the other parts left the page) and "parallel-safe" otherwise.',
    '- If the task is one line of work, or the parts would each need the others\' state, answer with a single part.',
    '- Each goal must stand on its own: copy every constraint, value, name, date and unit from the task that applies to',
    '  that part word for word, because the worker sees only its own goal.',
    '- site is the website the part works on (a host like "booking.com"), or "" if it has to search for one.',
    '- independent is true only when no part changes what another part sees and no two parts need the same site\'s',
    '  sign-in, cart or form. confidence (0 to 1) is how sure you are the split loses nothing against doing it in order.',
    `- At most ${MAX_PLAN_NODES} parts.`,
    '',
    'Answer with JSON only:',
    '{"independent":true,"confidence":0.9,"parts":[{"id":"a","goal":"<what this part does>","site":"<host or empty>",',
    '  "mode":"parallel-safe","dependsOn":[],"successCriteria":"<how to tell it is done>","steps":<a step budget, 5-40>}]}',
  ]
    .filter(Boolean)
    .join('\n');
}

interface RawPart {
  id?: unknown;
  goal?: unknown;
  mode?: unknown;
  dependsOn?: unknown;
  successCriteria?: unknown;
  steps?: unknown;
  startUrl?: unknown;
  site?: unknown;
}

interface RawPlan {
  parts: RawPart[];
  independent: boolean;
  confidence: number;
}

function parsePlan(text: string): RawPlan | null {
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.parts)) return null;
  return {
    parts: parsed.parts as RawPart[],
    independent: parsed.independent === true,
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
  };
}

/** The lowest confidence at which a split is taken; below it the task runs as one agent, which never loses accuracy to a split. */
export const MIN_SPLIT_CONFIDENCE = 0.8;

/**
 * Why a plan should not run as parallel parts, or null when it should. Parallel agents lose 39-70% on work done in order
 * (Google/MIT, 2025), so anything short of clearly independent parts on different sites runs as one agent.
 */
export function refuseSplit(plan: RawPlan): string | null {
  if (plan.parts.length < 2) return 'the task is one line of work';
  if (!plan.independent) return 'the parts depend on each other';
  if (plan.confidence < MIN_SPLIT_CONFIDENCE) return `the split is not certain enough (${plan.confidence})`;
  const parallelSites = plan.parts
    .filter(part => part.mode !== 'serial' && (!Array.isArray(part.dependsOn) || part.dependsOn.length === 0))
    .map(part => (typeof part.site === 'string' ? part.site.trim().toLowerCase().replace(/^www\./, '') : ''))
    .filter(Boolean);
  if (new Set(parallelSites).size < parallelSites.length) return 'two parts would work on the same site at once';
  return null;
}

/** What a one-clause request may be written with: Latin letters, digits and marks that do not set items apart. */
const ONE_CLAUSE = new RegExp('^[\\p{Script=Latin}0-9 !"#$%\'()\\-.=?@_’“”€£]+$', 'u');
/** Words that join, enumerate or compare, in English, Spanish, Portuguese, French and German. */
const JOINING =
  /\b(and|or|vs|versus|compar\w*|each|both|every|all|plus|also|then|than|between|across|several|multiple|different|two|three|four|five|sites|websites|stores|shops|y|e|o|u|ou|et|ni|cada|ambos|ambas|todos|todas|entre|varios|varias|chaque|tous|toutes|plusieurs|puis|und|oder|jede[mnrs]?|alle[mnrs]?|beide[mnrs]?|vergleich\w*|zwischen|mehrere[nr]?|dann)\b/i;
const HOST = /[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi;

/**
 * Whether a request is so plainly one line of work that asking for a split cannot help: `refuseSplit` only takes two or
 * more parts on different sites, and a short single clause that names at most one site has no two parts. Anything
 * doubtful is not, and is asked about.
 */
export function isPlainlyOneTask(task: string): boolean {
  const text = task.trim();
  return (
    text.length > 0 &&
    text.length <= 80 &&
    ONE_CLAUSE.test(text) &&
    // A second sentence is a second clause.
    !/[.?!]\s/.test(text) &&
    !JOINING.test(text) &&
    (text.match(HOST) ?? []).length <= 1
  );
}

/** "books.toscrape.com" or a full address as a page to open, or undefined when the part has no site of its own. */
function siteUrl(site: unknown): string | undefined {
  if (typeof site !== 'string' || !site.trim()) return undefined;
  const value = site.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return /\./.test(url.hostname) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A model's answer as a plan, or null when it is not one this layer can run. */
export function dagFromParts(
  runId: string,
  task: string,
  parts: RawPart[],
  options: { budgetTokens?: number; startUrl?: string } = {},
): PlanDag | null {
  if (parts.length === 0 || parts.length > MAX_PLAN_NODES) return null;
  const budgetTokens = options.budgetTokens ?? DEFAULT_RUN_BUDGET_TOKENS;
  const nodes: PlanNode[] = [];
  for (const [index, part] of parts.entries()) {
    const id = typeof part.id === 'string' && part.id.trim() ? part.id.trim() : `part_${index + 1}`;
    const goal = typeof part.goal === 'string' ? part.goal.trim() : '';
    if (!goal) return null;
    const steps = typeof part.steps === 'number' && part.steps > 0 ? Math.min(Math.round(part.steps), 60) : DEFAULT_NODE_BUDGET.steps;
    const mode: NodeMode = part.mode === 'serial' ? 'serial' : 'parallel-safe';
    nodes.push({
      id,
      goal,
      mode,
      dependsOn: Array.isArray(part.dependsOn) ? part.dependsOn.filter((dep): dep is string => typeof dep === 'string') : [],
      successCriteria: typeof part.successCriteria === 'string' && part.successCriteria.trim() ? part.successCriteria.trim() : `${goal} is done.`,
      // Each part may spend at most its share of the run, so one runaway part cannot eat the budget of the rest.
      budget: { steps, tokens: Math.floor(budgetTokens / parts.length) },
      // A part starts on its own site, not on the page the whole task started from.
      startUrl: typeof part.startUrl === 'string' ? part.startUrl : siteUrl(part.site) ?? options.startUrl,
    });
  }
  const dag: PlanDag = { runId, task, nodes, budgetTokens, startUrl: options.startUrl };
  const problems = validateDag(dag);
  if (problems.length > 0) {
    logger.warning(`the decomposition was refused: ${problems.join('; ')}`);
    return null;
  }
  return dag;
}

export async function decomposeTask(params: {
  runId: string;
  task: string;
  ask: AskFn;
  budgetTokens?: number;
  startUrl?: string;
  steps?: number;
  signal?: AbortSignal;
}): Promise<PlanDag & { splitRefused?: string }> {
  const fallback = (why: string) => {
    logger.info(`the task was not split: ${why}`);
    return {
      ...singleNodeDag(params.runId, params.task, {
        budgetTokens: params.budgetTokens ?? DEFAULT_RUN_BUDGET_TOKENS,
        startUrl: params.startUrl,
        steps: params.steps,
      }),
      splitRefused: why,
    };
  };
  let answer: string;
  try {
    answer = await params.ask(decomposePrompt(params.task, params.startUrl), params.signal, DECOMPOSE_SHAPE);
  } catch (error) {
    return fallback(`the split call failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const plan = parsePlan(answer);
  if (!plan) return fallback('the split call gave no usable plan');
  const refused = refuseSplit(plan);
  if (refused) return fallback(refused);
  return dagFromParts(params.runId, params.task, plan.parts, { budgetTokens: params.budgetTokens, startUrl: params.startUrl }) ?? fallback('the plan was not valid');
}
