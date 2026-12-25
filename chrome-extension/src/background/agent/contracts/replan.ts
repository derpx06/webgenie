import { shortAddress, shortParams } from '../memory/in-chat/ledger';
import type { ReplanDecision, ReplanTrigger } from './types';

export interface ReplanDecisionInput {
  /** False until the planner has run in this execution (new task, follow-up or resume). */
  planned: boolean;
  navigatorDone: boolean;
  /** The navigator produced no usable action last step (invalid output after re-asks, model error). */
  navigatorErrored: boolean;
  /** The last step asked the user; their answer must reach the planner. */
  waitingForHuman: boolean;
  /** The planner's last plan was sent back (a pending requirement, an unread page, a goal repeated without progress). */
  completionRefused?: boolean;
  /** The last step backed a claim with the page's own words: the answer may be in hand. */
  claimBacked?: boolean;
  /** The user sent a note while the task ran: the plan must take it into account before the next step. */
  steered?: boolean;
  /** A guard refused an action last step: the route the plan chose is closed, whatever the step count says. */
  guardRefused?: boolean;
  /** Consecutive steps whose last page-changing action validated failed or unknown. */
  unvalidatedSteps: number;
  /** The same actions were repeated on an unchanged page. */
  stalled: boolean;
  stepsSinceLastPlan: number;
  planningInterval: number;
  /** No navigator step since the last plan failed or stayed unconfirmed. Unset counts as not. */
  stepsPassedSinceLastPlan?: boolean;
  /** The last plan moved a requirement from applied back to pending. */
  requirementReopened?: boolean;
}

const replan = (trigger: ReplanTrigger, reason: string): ReplanDecision => ({ shouldReplan: true, trigger, reason });

/** Replans only when the planner can learn something new. Triggers are checked in precedence order. */
export function getReplanDecision(input: ReplanDecisionInput): ReplanDecision {
  if (!input.planned) return replan('initial', 'The task needs a plan.');
  if (input.waitingForHuman) return replan('human_needed', 'The user answered; the plan must use the answer.');
  if (input.steered) return replan('human_needed', 'The user steered the task; the plan must use their note.');
  if (input.completionRefused) return replan('completion_refused', 'The last plan was sent back; the planner plans again with the reason.');
  if (input.navigatorDone) return replan('contract_complete', 'The navigator reported completion; the planner verifies it.');
  if (input.navigatorErrored) return replan('navigator_error', 'The navigator could not produce a valid action.');
  // A refusal is the harness saying this route is closed. Waiting for a second one spends a step re-deciding against
  // the same closed route, and measured 3.8M tokens in one run.
  if (input.guardRefused) return replan('validation', 'A guard refused the last action; the plan needs another route.');
  if (input.unvalidatedSteps >= 2) {
    return replan('validation', `${input.unvalidatedSteps} consecutive steps did not validate.`);
  }
  if (input.stalled) return replan('progress_stall', 'The last steps repeated what the task had already done or seen.');
  // A backed claim is usually the answer: without this the navigator went on to notes and done, two to four calls,
  // before anyone looked. Not on every step, so claims backed one after another share a check.
  if (input.claimBacked && input.stepsSinceLastPlan >= 2) return replan('claim_backed', 'A claim was backed by the page; the planner checks whether the task is done.');
  // A plan whose steps all validate needs no check on a timer (up to 13 interval re-plans in one run of passing steps);
  // it is still checked after twice the interval, so a navigator drifting through passing steps is caught.
  // ponytail: fixed 2x ceiling; make it an option if long passing runs need a different oversight cadence.
  const onTrack = input.stepsPassedSinceLastPlan === true && !input.requirementReopened;
  if (input.stepsSinceLastPlan >= input.planningInterval * (onTrack ? 2 : 1)) return replan('step_interval', 'Planner interval elapsed.');
  return { shouldReplan: false, trigger: 'none', reason: 'The current plan remains active.' };
}

const GOAL_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'current', 'page', 'into', 'its', 'then']);

/** A goal's words, so a reworded repeat ("on this page" / "on the current page") still counts as the same goal. */
function goalWords(goal: string): Set<string> {
  return new Set(
    goal
      .toLowerCase()
      .replace(/[!-/:-@[-`{-~“”‘’…]+/g, ' ')
      .split(/\s+/)
      .filter(word => (word.length > 2 || /\d/.test(word)) && !GOAL_STOPWORDS.has(word)),
  );
}

function sameGoal(a: Set<string>, b: Set<string>): boolean {
  const shared = [...a].filter(word => b.has(word)).length;
  const union = a.size + b.size - shared;
  return union === 0 || shared / union >= 0.75;
}

/**
 * Goals the planner set and how often since the task last made progress (a new page state reached by a validated
 * action, a saved finding, a requirement applied, an answer from the user). Reviewed runs planned the same goal (the
 * same search, reopening the same articles) up to eight times until the token cap, with nothing telling the planner
 * that route had already failed.
 */
export class GoalRepeats {
  private goals: Array<{ goal: string; words: Set<string>; route?: string; plans: number }> = [];

  /**
   * Records a planned goal, with the route it names if that route was already tried (`TaskLedger.routeNamedIn`), and
   * returns how many times it has now been planned without progress. The route decides when it is known: a goal
   * reworded around the same dead route stops escaping the count, and a genuinely different route stops being counted
   * as a repeat because its words happen to match. Goal words are the fallback when no route is named.
   */
  plan(goal: string, route?: string): number {
    const words = goalWords(goal);
    const known = this.goals.find(entry =>
      route && entry.route ? entry.route === route : sameGoal(entry.words, words),
    );
    if (known) {
      known.goal = goal;
      known.route ??= route;
      return ++known.plans;
    }
    this.goals.push({ goal, words, route, plans: 1 });
    return 1;
  }

  progress(): void {
    this.goals = [];
  }

  /** Goals planned more than once without progress, most repeated first. */
  repeated(): string[] {
    return this.goals.filter(entry => entry.plans > 1).sort((a, b) => b.plans - a.plans).map(entry => entry.goal);
  }
}

/** Steps with nothing new before the task is told so; again after each further run of the same length. */
export const QUIET_STEPS = 5;
/**
 * Returns to an address this task had already left, before it is told so; again after each further run of as many. Over
 * 1,227 graded benchmark runs, three such returns were in 26% of the failed and 9% of the passed ones, with 19 steps left
 * on average in the failed ones: they rebuilt the same searches because no exact match existed.
 */
export const RETURNS = 3;
/** Tools that read: a read not made before on that page is new, even though the page does not change. */
const READING = /^(read_page|find_in_page|extract|eval_js|fetch_json|read_file|calculate|save_findings|view_screenshot|sniff_api)$/;
/** Tools that work a control: the first use of one is new, so a form filled one field at a time is never a loop. */
const WORKING = /^(click_element|input_text|fill_form|select_dropdown_option|apply_filter|send_keys|upload_file|drag\w*)$/;

/**
 * Whether the task still sees anything new. The stall check compares exact actions on an exact layout, so a loop that
 * varies a little escapes it: benchmark runs went back and forth between a blank page and the search that led to it for
 * 30 steps, or rebuilt the same filters until the step limit, while every step validated. New here means a page part
 * this task had not seen at that address, or a control worked or a read made there for the first time.
 * Replayed over the saved benchmark runs: no run that passed within 20 steps went past 5 quiet steps; the loops reached 6-16.
 */
export class Novelty {
  private readonly seen = new Map<string, { elements: Set<string>; most: number }>();
  private readonly acts = new Set<string>();
  private readonly quietPlaces = new Map<string, number>();
  private quiet = 0;
  /** Full addresses (search and filters included) the task has been at, and those it came back to since it last got on. */
  private readonly visited = new Set<string>();
  private returned = new Map<string, number>();
  private at = '';
  private circled = false;

  /** Whether the last step was one more return to a known address that makes it worth saying so. */
  goingInCircles(): boolean {
    return this.circled;
  }

  /** The addresses the task came back to, most often first. */
  returns(): string[] {
    return [...this.returned].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([address, times]) => {
      const [path, params = ''] = address.split('?');
      return `${shortAddress(`${path} ${shortParams(params)}`)}${times > 1 ? ` (x${times})` : ''}`;
    });
  }

  private arrive(url: string): void {
    this.circled = false;
    const [address, query = ''] = url.replace(/^https?:\/\/(www\.)?/i, '').replace(/#[^/!]*$/, '').split('?');
    // The same filters in another order, or a space written another way, are the same page.
    const params = query.split('&').filter(Boolean).map(part => part.replace(/\+|%20/g, ' ')).sort().join('&');
    const here = address.replace(/\/+$/, '').toLowerCase() + (params && `?${params}`);
    if (here === this.at) return;
    this.at = here;
    if (this.visited.has(here)) {
      this.returned.set(here, (this.returned.get(here) ?? 0) + 1);
      this.circled = [...this.returned.values()].reduce((sum, times) => sum + times, 0) % RETURNS === 0;
    }
    this.visited.add(here);
  }

  /** Records a step by the page it ended on and what it did; returns how many steps in a row brought nothing new. */
  step(page: { url: string; elements: string[] } | null, actions: Array<Record<string, unknown>>, passed: boolean, brought = false): number {
    this.circled = false;
    if (!page) return this.quiet;
    this.arrive(page.url);
    // The address without its query: a search that brings the same page again is not a new place.
    const place = page.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
    const known = this.seen.get(place);
    const shown = new Set(page.elements);
    const unseen = [...shown].filter(element => !known?.elements.has(element)).length;
    // One changed element is noise (a counter, an advert), unless the page grew: "Load more" adding a single item.
    let news = brought || !known || unseen >= Math.max(3, shown.size / 10) || (unseen > 0 && shown.size > known.most);
    this.seen.set(place, { elements: new Set([...(known?.elements ?? []), ...shown]), most: Math.max(known?.most ?? 0, shown.size) });
    for (const action of actions) {
      const [name = '', args] = Object.entries(action)[0] ?? [];
      // The index changes with every read of the page and the memory note with every step; neither makes an action new.
      const key = `${name}|${place}|${JSON.stringify(args ?? null, (field, value: unknown) => (field === 'index' || field === 'memory' || field === 'commits' ? undefined : value))}`;
      if (!this.acts.has(key) && (READING.test(name) || (passed && WORKING.test(name)))) news = true;
      this.acts.add(key);
    }
    if (news) this.settle();
    else {
      this.quiet++;
      this.quietPlaces.set(place, (this.quietPlaces.get(place) ?? 0) + 1);
    }
    return this.quiet;
  }

  /** Something else moved the task on: a finding, an applied requirement, the user. */
  progress(): void {
    this.settle();
    this.returned.clear();
    this.circled = false;
  }

  private settle(): void {
    this.quiet = 0;
    this.quietPlaces.clear();
  }

  /** The pages the quiet steps kept to, most visited first. */
  places(): string[] {
    return [...this.quietPlaces].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([place, times]) => `${place.slice(0, 90)}${times > 1 ? ` (x${times})` : ''}`);
  }
}
