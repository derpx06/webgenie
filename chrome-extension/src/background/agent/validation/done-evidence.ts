import type { AgentContext } from '../types';
import type { PlannerRequirement } from '../contracts/types';
import { DOMElementNode } from '../../browser/dom/views';
import type { BrowserState } from '../../browser/views';
import { addressKey, blockedPage, challengeOnPage, echoesActionResult, hostOf, isChallengeQuestion, sameBrand, sameSite } from './service';
import { visibleText } from './observation';

export interface DoneEvidence {
  skippable: boolean;
  /** Why the planner still has to check; empty when skippable. */
  reasons: string[];
}

/** Numbers and quoted text in an answer: the values a wrong answer would get wrong. */
export function reportedValues(answer: string): string[] {
  const quoted = [...answer.matchAll(/["“]([^"”]{2,80})["”]/g)].map(match => match[1]);
  const numbers = answer.match(/\d[\d.,:/-]*\d|\d/g) ?? [];
  return [...new Set([...quoted, ...numbers].map(value => value.trim().toLowerCase()))].filter(Boolean);
}

/**
 * What in an answer marks the place on the page it came from, most distinctive first: quoted and bold text and
 * multi-word names ("Emilia-Romagna Round", "Grizzly & Wolf Discovery Center"), then numbers. Words the task itself
 * says, and the sources list, mark nothing: scrolling to the answer's longest number put a live run on a "2027" badge
 * in another section, and the screenshot the user (and the judge) saw showed none of the answer.
 */
export function answerAnchors(answer: string, task = ''): string[] {
  const body = answer
    .split(/^\s*(?:#+\s*)?\**sources\**:?\s*$/im)[0]
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[\d+\]/g, ' ');
  const asked = task.toLowerCase();
  const names = [
    ...[...body.matchAll(/\*\*([^*\n]{3,80})\*\*/g)].map(match => match[1]),
    ...[...body.matchAll(/["“]([^"”\n]{3,80})["”]/g)].map(match => match[1]),
    ...(body.match(ANSWER_NAME) ?? []),
  ]
    .map(value => value.trim().replace(/[-’']+$/, '').toLowerCase())
    .filter(value => value.length >= 4 && !value.endsWith(':') && !asked.includes(value))
    .sort((a, b) => b.length - a.length);
  const numbers = (body.match(/\d[\d.,:/-]*\d|\d/g) ?? []).filter(value => !asked.includes(value)).sort((a, b) => b.length - a.length);
  return [...new Set([...names, ...numbers])];
}

/** Two or more capitalised words, joined by the small words names use. Built from a string: no /u literals here. */
// Words never carry a full stop and never run across a line, so "Discovery Center. The" ends at "Center".
const ANSWER_NAME = new RegExp("\\p{Lu}[\\p{L}\\p{N}'’-]*(?:[^\\S\\n]+(?:(?:&|of|the|and|de|del|di|la|le|du|von)[^\\S\\n]+)?[\\p{Lu}\\p{N}][\\p{L}\\p{N}'’-]*)+", 'gu');

/**
 * Whether a navigator's done carries enough evidence that the planner's check would only repeat it: the plan said this
 * phase finishes the task, nothing is pending or declined, every action of the phase validated, the answer quotes no
 * action result, and every number and quoted value in it is on the page. A reported failure is always checked.
 */
export function doneEvidence(context: AgentContext, answer: string, success: boolean, finalPhase: boolean): DoneEvidence {
  const reasons: string[] = [];
  if (!success) reasons.push('the navigator reports failure');
  if (!finalPhase) reasons.push('the plan did not mark this phase as the last');
  if (context.pendingQuestion || context.waitingForHuman) reasons.push('a question is pending');
  if (context.declinedCommitKeys.size > 0) reasons.push('the user declined an action');
  if (echoesActionResult(answer)) reasons.push('the answer quotes an action result');
  const contractId = context.currentContract?.id;
  if (context.validatedProgress.some(record => record.contractId === contractId && record.status !== 'completed')) {
    reasons.push('an action in this phase did not validate');
  }
  const page = context.promptState ? visibleText(context.promptState).toLowerCase() : '';
  if (!page) reasons.push('no page was read');
  const missing = reportedValues(answer).filter(value => !page.includes(value));
  if (page && missing.length > 0) reasons.push(`not on the page: ${missing.slice(0, 3).join(', ')}`);
  return { skippable: reasons.length === 0, reasons };
}

/** An answer saying something is not there. */
const ABSENCE = /\b(no (results?|matches|matching|items?|products?|listings?|records?)\b|not found|no\b[^.]{0,40}\b(was|were) found|there (is|are|was|were) no\b(?! (?:single|clear|one|exact|sole|outright)\b)|nothing (was )?found|no such|(could ?n[o']?t|cannot|can't|unable to|did ?n[o']?t) (find|locate)|(does|do) ?n[o']?t (exist|have))/i;
/** An answer saying the task cannot be done ("this site cannot…", "I am unable to…", "is not possible"). */
const GIVES_UP = /\b(can ?not|can't|could ?n[o']?t|unable to|not (?:possible|able to)|(?:does|do) ?n[o']?t (?:support|offer|allow|provide))\b/i;

/**
 * Whether a planner's done gives the task up before any step was taken on a web page. A live planner answered at step 0,
 * from the start address alone, that a job site "is for jobs in Ohio, I cannot search New York" without looking at it.
 */
export function givesUpUnseen(context: AgentContext, answer: string): boolean {
  return context.nSteps === 0 && /^https?:/i.test(context.promptState?.url ?? '') && GIVES_UP.test(answer);
}

/** A task without what it forbids: "Don't buy it or add it to the basket" asks for neither (live, told to add it). */
const withoutProhibitions = (task: string): string => task.replace(/\b(?:do ?n[o'’]?t|do not|never|without|no need to)\b[^.!?;\n]*/gi, ' ');

const ACTION_REQUEST = /\b(subscribe|unsubscribe|add .{0,40}\bto (my |the )?(cart|basket|list|wishlist)|buy|order|book|reserve|send|submit|fill (in|out)|sign ?up|register|create|delete|remove|post|apply|upload|log ?in|sign ?in|log ?out|sign ?out|cancel|join|follow)\b/i;
const CLAIMS_DONE = /\b(successfully|now (subscribed|signed (in|up)|logged (in|out)|registered|following)|(was|were|has been|have been) (added|sent|submitted|created|saved|booked|placed|removed|deleted|subscribed|posted|uploaded|cancell?ed|registered)|i (added|sent|submitted|created|booked|subscribed|filled|logged|removed|deleted|posted|uploaded|registered|cancell?ed))\b/i;

/**
 * Whether an answer says the task's action happened when no action that changes the page has completed in this task. A
 * live run asked the user to confirm a subscription, got a yes, and declared it done without ever clicking (H9).
 */
export function claimsUnactedSuccess(context: AgentContext, task: string, answer: string): boolean {
  if (!ACTION_REQUEST.test(withoutProhibitions(task)) || !CLAIMS_DONE.test(answer)) return false;
  return !context.validatedProgress.some(record => record.status === 'completed');
}

const ADD_TO_CART = /\badd\b[^.!?]{0,120}\b(?:to|into|in)\s+(?:my |the |your |our )?(?:shopping |online )?(?:cart|basket|bag|trolley)\b/i;
const CART_ADDRESS = /[/.?=&_-](?:cart|basket|bag|trolley|checkout)(?:[/.?=&_-]|$)/i;
/** A page naming what the cart now holds: a count above zero beside its name, a confirmation, or its total. */
const CART_HOLDS =
  /\badded to (?:your |the |my )?(?:shopping )?(?:cart|basket|bag|trolley)\b|\b(?:cart|basket|bag|trolley)\b\W{0,4}(?:\(?[1-9]\d?\)?\s?(?:items?|products?)?\b|(?:contains|has|with)\s[1-9])|\b[1-9]\d?\s(?:items?|products?)?\s?in (?:your |the |my )?(?:shopping )?(?:cart|basket|bag|trolley)\b|\bcart subtotal\b/i;

/**
 * Whether an answer says an item the task wanted in the cart was added while no page of the task showed the cart holding
 * anything. Live, a shop answered "Add to cart" by marking the item unavailable; the press counted as done, and the cart
 * was empty.
 */
export function cartUnseen(context: AgentContext, task: string, answer: string): boolean {
  if (GIVES_UP.test(answer) || ABSENCE.test(answer)) return false;
  if (!ADD_TO_CART.test(withoutProhibitions(task)) || !/\b(?:cart|basket|bag|trolley)\b/i.test(answer) || !/\b(?:added|in (?:your|the))\b/i.test(answer)) return false;
  const pages = [...(pagesSeen.get(context) ?? [])];
  return !pages.some(([url, text]) => CART_ADDRESS.test(url.replace(/^https?:\/\/[^/]+/, '')) || CART_HOLDS.test(text));
}

/** How many items the cart in front lists by their Remove buttons, or 0 when the page is no cart. */
export function cartLines(context: AgentContext): number {
  if (!CART_ADDRESS.test((context.promptState?.url ?? '').replace(/^https?:\/\/[^/]+/, ''))) return 0;
  return buttonNames(context).filter(name => /^(?:remove|delete)\b/.test(name)).length;
}

/** Ways into more of the site: a listing of everything, a directory, a country or location switch. */
const WAY_IN = /\b(?:(?:view|see|show|browse|explore) (?:all|more)|directory|(?:all )?categories|departments|(?:change|select|choose) (?:your )?(?:country|region|location|city|store|language)|site ?map|a ?(?:-|to) ?z|(?:more|all|advanced) (?:filters|search|options)|advanced)\b/i;
const waysIn = new WeakMap<AgentContext, Map<string, string>>();

/** Notes such ways on the page in front, for `unopenedWays`. */
function noteWaysIn(context: AgentContext): void {
  const seen = waysIn.get(context) ?? new Map<string, string>();
  waysIn.set(context, seen);
  for (const node of context.promptState?.selectorMap?.values() ?? []) {
    const label = (node.attributes?.['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
    if (label.length <= 40 && seen.size < 40 && WAY_IN.test(label)) seen.set(label, pageHere(context));
  }
}

/** The ways seen in this task and never pressed, as `"View all resources" on site.test/hub`; the latest five. */
export function unopenedWays(context: AgentContext): string[] {
  return [...(waysIn.get(context) ?? [])]
    .filter(([label]) => !context.recentActions.some(action => action.toLowerCase().includes(label.toLowerCase())))
    .slice(-5)
    .map(([label, page]) => `"${label}" on ${page.replace(/^https?:\/\/(www\.)?/, '')}`);
}

/**
 * Links of this page worded like the task and not opened yet, as `[9] "Check benefits and financial support you can get"`:
 * at least three of the task's words, making up most of the label. Live, exactly that link was passed over for a narrower one.
 */
export function linksLikeTask(context: AgentContext): string[] {
  const asked = informationWords(context.messageManager?.latestTask?.() ?? '');
  if (asked.size < 3) return [];
  const found: string[] = [];
  for (const [index, node] of context.promptState?.selectorMap ?? []) {
    if (node.tagName?.toLowerCase() !== 'a' || (context.promptIndexes && !context.promptIndexes.has(index))) continue;
    const label = (node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(3)).replace(/\s+/g, ' ').trim();
    if (label.length > 90 || context.recentActions.some(action => action.toLowerCase().includes(label.toLowerCase()))) continue;
    const words = [...informationWords(label)];
    const shared = words.filter(word => asked.has(word)).length;
    if (shared >= 3 && shared >= words.length * 0.75) found.push(`[${index}] "${label}"`);
  }
  return found.length <= 3 ? found : [];
}

/** A button that puts an item in the cart, the item named in it or not ('Add "KIVIK Sofa" to cart'). */
export const ADD_TO_CART_BUTTON = /^\W*add\b.{0,120}? to (?:my |your |the )?(?:shopping )?(?:cart|basket|bag|trolley)\b/i;

/** A page saying its search or listing came back empty. */
const EMPTY_RESULTS = /\b(no (\w+ )?(results?|matches)|no matching|no (?!reviews?\b)\w+ (are|is|were) available|0 (results?|matches|items)|nothing (was )?found|not found|did ?n[o']?t match|could ?n[o']?t find|returned no)\b/i;

/** Whether an answer says that something was not found or does not exist. */
export const saysAbsent = (answer: string): boolean => ABSENCE.test(answer) || NONE_MATCHED.test(answer);

/**
 * Whether an answer of absence ("no results", "not found", or a reported failure) rests on a page that was never read:
 * no page read on the current address and no empty-result message in the page state.
 */
export function absenceUnread(context: AgentContext, answer: string, reportedFailure: boolean): boolean {
  const state = context.promptState;
  if (!state || !/^https?:/i.test(state.url)) return false;
  if (!reportedFailure && !ABSENCE.test(answer)) return false;
  if (context.pageRead?.url === state.url) return false;
  return !EMPTY_RESULTS.test(visibleText(state));
}

/**
 * Whether an answer saying something does not exist rests on too few routes. Absence is credible when at least
 * `minKinds` different kinds of route (the site's search, its filters, its categories, an address, a web search) came
 * back empty, or when a filtered listing itself states zero results; one empty search is not evidence that a thing does
 * not exist, it is evidence about that search. A task that searched nothing is not judged here: its answer is about the
 * page in front of it, not about a search. Inviting absence costs more than refusing it once (WebArena's N/A hint made
 * GPT-4 call 54.9% of feasible tasks impossible), so the caller sends such an answer back once and then accepts it.
 */
export function absenceUnderexplored(context: AgentContext, answer: string, minKinds: number, task = ''): boolean {
  if (minKinds < 2) return false;
  const own = withoutTaskWords(answer, task);
  if (!ABSENCE.test(own) && !NONE_MATCHED.test(own)) return false;
  const routes = context.ledger?.routes() ?? [];
  if (routes.length === 0) return false;
  const empty = context.ledger.emptyRouteKinds();
  // A listing filtered down to zero results has already answered the question for the criteria it was filtered on.
  return !empty.has('facet') && empty.size < minKinds;
}

/** A word, number or amount of a quote, in any script. Built from a string: the compile target has no /u literals. */
const EVIDENCE_TOKEN = new RegExp("[\\p{L}\\p{N}][\\p{L}\\p{N}'’.,%$€£-]*", 'gu');

/**
 * Whether a quote is really on the page in front of the agent: its text, its element attributes, its address, or the
 * page it last read. A quote that spans several elements is rendered differently in the element list than on the page,
 * so every word and number of it being there counts too.
 * ponytail: a loose token match; if fabricated claims slip through it, require the run of words in order.
 */
export function evidenceOnPage(context: AgentContext, evidence: string): boolean {
  return quotedIn(`${evidenceHaystack(context) ?? ''}\n${flat(context.pageRead?.text ?? '')}`, evidence);
}

/** Whether a quote is in the data fetch_json last read from this same site. */
export function evidenceInReply(context: AgentContext, evidence: string): boolean {
  const { jsonRead, promptState } = context;
  return !!jsonRead && !!promptState && sameSite(hostOf(jsonRead.url), hostOf(promptState.url)) && quotedIn(flat(jsonRead.text), evidence);
}

const flat = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();

function quotedIn(page: string, evidence: string): boolean {
  const wanted = flat(evidence).trim();
  if (!wanted) return false;
  if (!/[a-z0-9]/i.test(page)) return false;
  if (page.includes(wanted)) return true;
  const covers = (quote: string) => {
    const tokens = quote.match(EVIDENCE_TOKEN) ?? [];
    return tokens.length >= 3 && tokens.every(token => page.includes(token));
  };
  if (covers(wanted)) return true;
  // A quote copied from the element list carries its markup ("[76]^<a href=\"/p/x...\">Rating 4.9 />"): tag names,
  // truncated addresses and our own annotations are not page text, and refusing them sent a live run round the same
  // claim twice (Best Buy, "Unavailable"). The words between the tags are what must be on the page.
  const text = flat(evidence.replace(ELEMENT_MARKUP, ' ')).trim();
  // Markup with no words in it ("[76]^") quotes nothing: it backs no claim.
  return text !== wanted && HAS_WORD.test(text) && (page.includes(text) || covers(text));
}

/**
 * What stands round a quote on the page, and which of the task's words that the claim uses are not there. Finding the quote
 * was reported as the claim being backed: live, "$38,899" was found and reported as the federal tax, one line above the
 * tax itself, and "All" stood for the yearly chart.
 */
export function quoteContext(context: AgentContext, claim: string, evidence: string): string {
  const state = context.promptState;
  if (!state) return '';
  const lines = visibleText(state).split('\n').map(line => line.trim()).filter(Boolean);
  const wanted = evidence.replace(/\s+/g, ' ').trim().toLowerCase();
  const at = lines.findIndex(line => line.toLowerCase().includes(wanted));
  const around = at < 0 ? '' : lines.slice(Math.max(0, at - 2), at + 3).join(' / ').slice(0, 400);
  const near = informationWords(`${around} ${evidence} ${state.title ?? ''}`);
  const asked = informationWords(context.messageManager?.latestTask?.() ?? '');
  const absent = around ? [...informationWords(claim)].filter(word => asked.has(word) && !near.has(word)).slice(0, 5) : [];
  return `${around ? `Around them the page reads: "${around}". ` : ''}${absent.length > 0 ? `The task's words ${absent.map(word => `"${word}"`).join(', ')} are not there: make sure this is the right figure, row or option. ` : ''}`;
}

const HAS_WORD = new RegExp('[\\p{L}\\p{N}]', 'u');

/** The element list's own syntax: an index, the new-element mark, an opening tag with its attributes, a closing `/>`, the bars between cells. */
const ELEMENT_MARKUP = /\^?\[\d+\]\^?|<\/?[a-z][^>]*>|\/>|\|/gi;

/**
 * The values a finished answer states that no page has shown: its numbers and quoted texts that are not on the current
 * page, when no claim of this task was ever checked against a page with `assert`. Answers that claimed what the page
 * never showed were 6 of the 27 judged failures in the reviewed round — near-zero wasted steps, maximum damage.
 *
 * An answer reporting failure or absence states nothing to check, a task answered without a single step is not a claim
 * about a page (`givesUpUnseen` and `absenceUnread` cover those), a page that could not be read proves nothing either
 * way, and one passing assertion means the agent did put its claim to the page. What the agent itself typed is on the
 * page whether or not the latest read shows it back.
 */
export function unbackedValues(context: AgentContext, answer: string, reportedFailure: boolean, task = ''): string[] {
  const own = withoutTaskWords(answer, task);
  if (reportedFailure || ABSENCE.test(own) || NONE_MATCHED.test(own) || NOT_SHOWN.test(own)) return [];
  if (context.nSteps === 0) return [];
  if (context.assertions.some(item => item.passed)) return [];
  const page = evidenceHaystack(context);
  if (page === null) return [];
  const typed = [...context.typedValues.values()].join('\n').toLowerCase();
  // Any page of the task: what a listing showed is still true on the item opened from it.
  const pages = [page, ...(pagesSeen.get(context)?.values() ?? [])];
  return reportedValues(answer).filter(value => !typed.includes(value) && !pages.some(text => text.includes(value)));
}

/**
 * Whether the text holds the value as whole words: "10" is not in "10558849" or "10.99". Scripts written without
 * spaces (Chinese, Japanese) have no boundary to ask for.
 */
function holds(text: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const edge = '[\\p{Script=Latin}\\p{N}]';
  // "#result" starts with its own boundary: in an address a letter stands before it.
  const start = /^[#?&/=]/.test(value) ? '' : `(?<!${edge}|\\p{N}[.,])`;
  return new RegExp(`${start}${escaped}(?!${edge}|[.,]\\p{N})`, 'u').test(text);
}

/** What an applied requirement's evidence names that a page can be searched for: double-quoted text and URL parameters. */
function evidenceValues(evidence: string): string[] {
  const quoted = [...evidence.matchAll(/["“]([^"”]{2,80})["”]/g)].map(match => match[1]);
  const params = evidence.match(/[\w.[\]-]+=[^\s&,;)"”]+/g) ?? [];
  return [...quoted, ...params].map(value => value.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
}

/** What each address of this task last showed: evidence read on a listing is still true on the item opened from it. */
const pagesSeen = new WeakMap<AgentContext, Map<string, string>>();

export function notePageSeen(context: AgentContext): void {
  const text = evidenceHaystack(context);
  if (text === null) return;
  const seen = pagesSeen.get(context) ?? new Map<string, string>();
  pagesSeen.set(context, seen.set(context.promptState?.url ?? '', text));
  noteWaysIn(context);
}

export function forgetPagesSeen(context: AgentContext): void {
  pagesSeen.delete(context);
  waysIn.delete(context);
  backedOn.delete(context);
}

/** The address of the page each applied requirement was first shown on, by requirement key. */
const backedOn = new WeakMap<AgentContext, Map<string, string>>();

/** An address without its query and fragment. */
export const pagePath = (url: string) => url.split(/[?#]/)[0];

/**
 * Stale on this page, unless the task has moved on from the page that showed it: a detail page or a cart owes the filter
 * nothing, while the same listing without it lost it (a go_back, a re-render). Any other page that merely has the word
 * (a home page listing "Red") excuses nothing.
 * ponytail: a filter kept in the path itself is excused by the filtered address; compare history entries if that bites.
 */
function isGone(context: AgentContext, page: string, item: PlannerRequirement): boolean {
  if (!isStale(page, item) || inTitleOrAddress(context, item)) return false;
  // A cart shows no filters, wherever the evidence was first seen.
  if (CART_ADDRESS.test((context.promptState?.url ?? '').replace(/^https?:\/\/[^/]+/, ''))) return false;
  const backed = backedOn.get(context)?.get(requirementKey(item.requirement));
  const here = context.promptState?.url ?? '';
  // The same address with something added to it is a panel or an item opened over the list, which owes the filter nothing.
  return backed === undefined || (pagePath(backed) === pagePath(here) && !(here !== backed && here.startsWith(backed)));
}

/**
 * Whether one quoted text of the evidence has all its words in the page's title and address, in any order: a filter
 * rewrote the title "85747, AZ Homes for Sale" as "Homes for Sale in 85747, AZ", and a finished search was sent back.
 */
function inTitleOrAddress(context: AgentContext, item: PlannerRequirement): boolean {
  const words = (text: string) => text.toLowerCase().split(NOT_A_WORD).filter(Boolean);
  const state = context.promptState;
  const has = new Set(words(`${state?.title ?? ''} ${state?.url ?? ''}`));
  return evidenceValues(item.evidence ?? '').some(value => {
    const wanted = words(value);
    return !value.includes('=') && wanted.length >= 3 && wanted.every(word => has.has(word));
  });
}

/** Notes where a requirement newly marked applied is shown: the page in front, or else the latest one that showed it. */
function noteBackedOn(context: AgentContext, item: PlannerRequirement, isNew: boolean): void {
  if (item.status !== 'applied' || !item.evidence || evidenceValues(item.evidence).length === 0) return;
  const paths = backedOn.get(context) ?? new Map<string, string>();
  backedOn.set(context, paths);
  const key = requirementKey(item.requirement);
  if (paths.has(key) && !isNew) return;
  const page = evidenceHaystack(context);
  const url =
    page !== null && !isStale(page, item)
      ? context.promptState?.url ?? ''
      : [...(pagesSeen.get(context) ?? [])].filter(([, text]) => !isStale(text, item)).at(-1)?.[0];
  if (url !== undefined) paths.set(key, url.split('#')[0]);
}

/**
 * Applied requirements whose recorded evidence the current page no longer shows: none of its quoted texts or URL
 * parameters is in the page text, an attribute (a selected value, a label) or the address. Filters claimed applied
 * were gone by the end (a later go_back removed a checkbox filter). Evidence with nothing to search for is not judged,
 * and neither is evidence another page of the task showed (a result, a cart or a map was opened since).
 */
export function staleRequirements(context: AgentContext, requirements: PlannerRequirement[]): PlannerRequirement[] {
  const page = evidenceHaystack(context);
  if (page === null) return [];
  return requirements.filter(item => isGone(context, page, item));
}

function isStale(page: string, item: PlannerRequirement): boolean {
  if (item.status !== 'applied' || !item.evidence) return false;
  const values = evidenceValues(item.evidence);
  // "Number of users ... 100" leaves out what stands between: each piece is looked for on its own.
  const shown = (value: string) => value.split(/\s*(?:\.{3}|\u2026)\s*/)
    .filter(Boolean).every(piece => holds(page, piece) || ((piece.match(EVIDENCE_TOKEN) ?? []).length >= 3 && piece.match(EVIDENCE_TOKEN)!.every(token => holds(page, token))));
  return values.length > 0 && !values.some(shown);
}

/**
 * Everything on the page an applied requirement's evidence may be found in: its text, its addresses and its attributes.
 * Null when the page holds nothing to search: it could not be read in time, or it was read while re-rendering and came
 * back with no content at all. Such a read is not evidence that a filter or sort is gone (a live run read the page while
 * it re-rendered after sorting, was told the sort had vanished, and undid the sort that had in fact been applied).
 */
function evidenceHaystack(context: AgentContext): string | null {
  const state = context.promptState;
  if (!state || state.unreadable) return null;
  const parts = [visibleText(state)];
  const stack: unknown[] = state.elementTree ? [state.elementTree] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node instanceof DOMElementNode) {
      parts.push(...Object.values(node.attributes ?? {}));
      stack.push(...node.children);
    }
  }
  if (!/[a-z0-9]/i.test(parts.join(''))) return null;
  parts.push(state.url ?? '');
  try {
    parts.push(decodeURIComponent((state.url ?? '').replace(/\+/g, ' ')));
  } catch {
    // A malformed address is searched as it is.
  }
  return parts.join('\n').replace(/\s+/g, ' ').toLowerCase();
}

/** In any script: Latin letters alone made every Hindi, Chinese or Russian condition the same, empty one. */
const NOT_A_WORD = new RegExp('[^\\p{L}\\p{M}\\p{N}]+', 'gu');

/**
 * A requirement's identity across plans. The planner rewords the same constraint from plan to plan, most often by adding
 * a parenthetical about what is left to do ("most experienced agent (Years of Experience filter needs to be applied)"),
 * which made every plan look like a new requirement and let an applied one start again from pending.
 */
export function requirementKey(requirement: string): string {
  return requirement.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(NOT_A_WORD, ' ').trim();
}

/** Evidence saying a value was typed somewhere. */
const TYPED_EVIDENCE = /\b(typ(ed|ing)|enter(ed)?|input(ted)?|fill(ed)?|wrote|written|key(ed)?|search (box|bar|field|input)|into the (field|box|input))\b/i;
/** Evidence saying the site itself took the value: a control set, a suggestion chosen, a parameter in the address. */
const COMMITTED_EVIDENCE =
  /\b(filter(s|ed)?|sort(ed)?|select(ed|ion)?|check(ed|box)?|chip|facet|option|toggle|suggestion|autocomplete|chose|chosen|click(ed)?|dropdown|radio|slider|url|address|parameter|applied by)\b|[\w-]+=\S/i;

/** Whether the only thing this evidence says is that something was typed. */
function typedOnlyEvidence(evidence: string): boolean {
  return TYPED_EVIDENCE.test(evidence) && !COMMITTED_EVIDENCE.test(evidence);
}

/**
 * The plan's requirements with what is already applied kept applied. A plan that lists a requirement it had marked
 * applied as pending again has it restored, so the phase is not planned a second time; only evidence gone from the
 * current page reopens it, and each requirement may be reopened once (a live run re-applied one filter three times,
 * losing the sort it had, until the task hit the token cap).
 */
export function mergeRequirements(context: AgentContext, planned: PlannerRequirement[], changes = userChanges(context)): PlannerRequirement[] {
  // A plan that lists nothing while its own reading of the request names conditions: those are the list. Four of nine live
  // plans with an empty list had them there, and nothing was ever checked against the page.
  const incoming: PlannerRequirement[] =
    planned.length === 0 && context.requirements.length === 0 && !context.brief?.seeded
      ? (context.brief?.constraints ?? []).map(requirement => ({ requirement, status: 'pending' }))
      : planned;
  if (context.brief) context.brief.seeded = true;
  // The user has changed nothing, so no condition of theirs can have gone: one a later plan leaves out stays as it was
  // (live: three conditions became none, six became none, and both tasks finished on something else).
  const kept = changes === context.requirementsSaid ? context.requirements.filter(item => !restated(item, incoming)) : [];
  context.requirementsSaid = changes;
  return [...settleRequirements(context, incoming), ...kept.map(item => ({ ...item, carried: true }))].slice(0, MAX_REQUIREMENTS);
}

/**
 * How many times the user said something since the task began that may change what it asks for. A yes, a no, a "done" after
 * a sign-in and a password change nothing. Read before a plan is asked for: a note that arrives meanwhile is not in it.
 */
export function userChanges(context: AgentContext): number {
  return (context.messageManager?.saidSinceTask?.() ?? []).filter(said => {
    const answer = /^Answer from the user:\s*([^]*)$/.exec(said)?.[1];
    return answer === undefined || (!/\{\{secret_\d+\}\}/.test(answer) && wordsOf(answer).length > 1);
  }).length;
}

const MAX_REQUIREMENTS = 16;
/** Words that say how a value bounds a result or hold a sentence together: shared by conditions that have nothing in common. */
const REQUIREMENT_FILLER = new Set(
  'the a an of in to for and or with is be by at on only that has must under over below above between within than less more up max min maximum minimum'.split(' '),
);
/** Splits the words of any language, those written without spaces included. */
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' });

function wordsOf(text: string): string[] {
  return [...SEGMENTER.segment(text.toLowerCase())].filter(part => part.isWordLike).map(part => part.segment);
}

/**
 * Whether a new list still carries this condition, reworded or split: every number of it is there, and one entry shares at
 * least half of its other words.
 */
function restated(item: PlannerRequirement, incoming: PlannerRequirement[]): boolean {
  const split = (text: string) => {
    const words = wordsOf(text).filter(word => !REQUIREMENT_FILLER.has(word));
    const isNumber = (word: string) => /\d/.test(word);
    return { numbers: words.filter(isNumber), words: words.filter(word => !isNumber(word)).map(word => word.replace(/(?<=..)(s|ed|ing)$/, '')) };
  };
  const own = split(item.requirement);
  const others = incoming.map(other => split(other.requirement));
  const numbers = new Set(others.flatMap(other => other.numbers));
  return (
    own.numbers.every(number => numbers.has(number)) &&
    (own.words.length === 0 || others.some(other => own.words.filter(word => other.words.includes(word)).length * 2 >= own.words.length))
  );
}

/**
 * Whether every number the evidence names was typed as a field's whole value, submitted, and is still on the page: a
 * calculator took it (live: 100 users, 1024 TB and 50 TB with the price for them shown, and the answer was sent back).
 * A search box only completes a query, so evidence naming one does not count.
 */
function submittedNumbers(context: AgentContext, item: PlannerRequirement): boolean {
  const evidence = item.evidence ?? '';
  const named = [...numbersIn(evidence)];
  const page = evidenceHaystack(context);
  if (named.length === 0 || page === null || /search/i.test(evidence)) return false;
  const sent = new Set<string>();
  for (const step of context.history?.history ?? []) {
    const actions: Record<string, { text?: string; submit?: boolean; fields?: { value?: unknown }[] }>[] = step.modelOutput ? JSON.parse(step.modelOutput).action : [];
    actions.forEach((action, i) => {
      const args = Object.values(action)[0];
      if (!args?.submit || !step.result[i]?.executed || step.result[i].error) return;
      for (const value of [args.text, ...(args.fields ?? []).map(field => field.value)]) {
        if (/^\s*\d[\d.,]*\s*$/.test(String(value ?? ''))) numbersIn(String(value)).forEach(number => sent.add(number));
      }
    });
  }
  const shown = numbersIn(page);
  return named.every(number => sent.has(number) && shown.has(number));
}

function settleRequirements(context: AgentContext, incoming: PlannerRequirement[]): PlannerRequirement[] {
  const previous = new Map(context.requirements.map(item => [requirementKey(item.requirement), item]));
  const gone = new Set(staleRequirements(context, context.requirements).map(item => requirementKey(item.requirement)));
  return incoming.map(item => {
    const key = requirementKey(item.requirement);
    const before = previous.get(key);
    noteBackedOn(context, item, before?.status !== 'applied');
    // Typing a value is not applying it: it counts once the site acts on it — a suggestion chosen, a control set, a
    // parameter in the address. A criterion typed into a field and never committed is the most common silent wrong
    // answer in the reviewed runs, and it reads as applied to the planner that typed it.
    if (item.status === 'applied' && before?.status !== 'applied' && typedOnlyEvidence(item.evidence ?? '') && !submittedNumbers(context, item)) {
      return { ...item, status: 'pending', evidence: `${item.evidence} (typing alone does not apply it)` };
    }
    if (!before || before.status !== 'applied') return item;
    // Restated as applied with its evidence left out: the evidence recorded before still stands for it (benchmark: 111
    // of 190 applied requirements came without any, and finished answers were sent back for it).
    if (item.status === 'applied') return item.evidence?.trim() ? item : { ...item, evidence: before.evidence };
    if (item.status !== 'pending') return item;
    if (gone.has(key) && !context.requirementReopens.has(key)) {
      context.requirementReopens.add(key);
      return item;
    }
    return { ...item, status: 'applied', evidence: item.evidence ?? before.evidence };
  });
}

/** Roles and tags of a control a site filters, sorts or chooses with. */
const CONTROL_ROLE = /^(checkbox|radio|combobox|listbox|option|switch|slider|spinbutton|menuitemcheckbox|menuitemradio|tab)$/;
const CONTROL_TAG = /^(select|option|input|summary)$/;
/** A requirement asking for the extreme of an ordering: a sort control answers it, whatever it is named. */
const SUPERLATIVE = /\b(cheapest|lowest|highest|newest|latest|oldest|earliest|nearest|closest|largest|smallest|biggest|longest|shortest|fastest|best|top|most|least|max|maximum|min|minimum)\b/i;
/** Whether a requirement asks for such an extreme. "At least four stars" and "minimum salary of $4,000" set a bound instead. */
const wantsExtreme = (requirement: string): boolean =>
  SUPERLATIVE.test(requirement.replace(/\bat (?:least|most)\b|\btop (?:\d+|two|three|four|five|six|seven|eight|nine|ten) (?:results?|items?|listings?|entries|rows|matches|hits)\b/gi, '').replace(/\b(?:max|min)(?:imum)?\b(?=.*\d)/gi, ''));
const SORT_CONTROL = /\b(sort|order by|ordering|relevance|ranking)\b/i;

/**
 * What the page offers to filter, sort or choose with: the controls themselves, the headers of collapsed filter
 * sections (a facet nobody has opened yet is still offered), and short links and buttons, which is what many sites
 * build their facets from. Long link texts are left out: an item's own title is not a control.
 */
function controlLabels(state: BrowserState): string {
  const labels: string[] = [];
  const stack: unknown[] = state.elementTree ? [state.elementTree] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!(node instanceof DOMElementNode)) continue;
    stack.push(...node.children);
    const role = node.attributes.role ?? '';
    const tag = node.tagName ?? '';
    const label = [node.attributes['aria-label'], node.attributes.name, node.attributes.placeholder, node.attributes.title, node.getAllTextTillNextClickableElement(2)]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!label) continue;
    const collapsed = node.attributes['aria-expanded'] === 'false';
    const shortAction = /^(a|button)$/.test(tag) || /^(link|button)$/.test(role);
    if (CONTROL_ROLE.test(role) || CONTROL_TAG.test(tag) || collapsed || (shortAction && label.length <= 40)) labels.push(label);
  }
  return labels.join('\n').toLowerCase();
}

/**
 * Pending requirements that nothing on this page can apply: no control, collapsed filter header, short facet link or
 * sort control shares a word or a number with them. It is the look-before-you-commit check that a world model would
 * guess at — the page is there, it is cheap to read and it is never wrong about itself — and it only answers once the
 * page has been in front of the agent (a read of it, or a step that landed on it), never on first sight.
 *
 * ponytail: word overlap against control labels; if a site names its facets in words no requirement uses, this reports
 * a control it has. That is why the report is behind an option until a gate run measures it.
 */
export function unmatchedRequirements(context: AgentContext, requirements: PlannerRequirement[]): string[] {
  const state = context.promptState;
  const pending = requirements.filter(item => item.status === 'pending');
  if (!state || state.unreadable || pending.length === 0) return [];
  if (context.pageRead?.url !== state.url && !context.ledger?.landedOn(state.url)) return [];
  const labels = controlLabels(state);
  if (!labels) return [];
  const labelWords = informationWords(labels);
  const labelNumbers = numbersIn(labels);
  const sorts = SORT_CONTROL.test(labels);
  return pending
    .filter(item => {
      const words = [...informationWords(item.requirement)];
      const numbers = [...numbersIn(item.requirement)];
      if (words.length === 0 && numbers.length === 0) return false;
      if (wantsExtreme(item.requirement) && sorts) return false;
      return !words.some(word => labelWords.has(word)) && !numbers.some(number => labelNumbers.has(number));
    })
    .map(item => item.requirement);
}

/** Whether an element sits in the page's menu, header or footer: a "Cards" menu there filters nothing. */
export function inPageFrame(node: DOMElementNode): boolean {
  for (let up = node.parent; up; up = up.parent) {
    if (/^(nav|header|footer)$/i.test(up.tagName ?? '') || /^(navigation|banner|contentinfo)$/.test(up.attributes?.role ?? '')) return true;
  }
  return false;
}

/**
 * What is still pending and has a control of its own on this page that was not used, as `"beginner level": [17] "Level"`.
 * Live, courses and threads were opened straight from a typed search with the site's level filter and replies sort beside
 * them. Nothing when the link pressed is itself such a choice, or when it shows the panel's results.
 */
export function unusedControls(context: AgentContext, link: string): string[] {
  const pressed = [...informationWords(link)];
  if (PANEL_APPLY.test(link) || /^\W*(?:reset|clear|remove|undo)\b/i.test(link)) return [];
  // A list with nothing in it has nothing to filter: another link is the way on (live, "iPhone 15" refused twice beside "0 products").
  const counts = [...(context.promptState ? visibleText(context.promptState) : '').matchAll(/(\d[\d,.]*)\+?\s+(?:results?|items|products|matches|listings)\b/gi)];
  if (counts.length > 0 && counts.every(([, count]) => Number(count) === 0)) return [];
  const pending = (context.requirements ?? []).filter(item => item.status === 'pending');
  if (pressed.length > 0 && pending.some(item => pressed.every(word => informationWords(item.requirement).has(word)))) return [];
  // Opening an item past a closed filter panel (live, homes were opened with "garden" and "unfurnished" pending beside
  // "Filters (3)"). A replay over 491 saved runs met this 9 times.
  const panel = pressed.length > 0 ? closedFilterPanel(context) : null;
  return pending.flatMap(item => {
    const control = controlFor(context, item);
    if (!control) return panel && !wantsExtreme(item.requirement) && !DEED.test(item.requirement.trim()) ? [`"${item.requirement}": ${panel}`] : [];
    const node = context.promptState?.selectorMap.get(Number(control.slice(1, control.indexOf(']'))));
    const set = ['checked', 'aria-checked', 'aria-pressed', 'aria-selected'].some(name => node?.attributes[name] === 'true');
    // Without its count: "Brand" reads "Brand (1)" once a brand is ticked in it, and was named as unused then (live).
    const label = controlName(control.slice(control.indexOf('"') + 1, -1));
    // A sort button names its choice: after "Highest Rated" was pressed, "Sort Highest Rated" was named as unused (live).
    const choice = label.replace(/\b(?:sort(?:ed)?|order(?:ed)?|by)\b|:/g, '').trim();
    const used = context.recentActions.some(action => action.toLowerCase().includes(label) || (choice.length > 3 && SORT_CONTROL.test(label) && action.toLowerCase().includes(choice)));
    return set || used ? [] : [`"${item.requirement}": ${control}`];
  });
}

const NOT_GIVEN =
  '(?:ask (?:the )?(?:agent|seller|landlord)|not (?:given|specified|stated|provided|available|disclosed|listed|known|applicable)|n/a\\b|tb[acd]\\b|unknown|undisclosed|(?:up)?on request|price on application|poa\\b|to be (?:confirmed|announced|determined))';
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A "label: value" of these words whose label the page answers with "not given": what the page says there, else null.
 * Live, two homes whose pages said "Council Tax: Ask agent" were saved, and reported, as "Council Tax Band: B".
 */
export function saidNotGiven(context: AgentContext, text: string): string | null {
  const page = (context.promptState ? visibleText(context.promptState) : '').replace(/\s+/g, ' ').toLowerCase();
  for (const [, label, value] of text.matchAll(/([A-Za-z][A-Za-z /'-]{3,40}?)\**:\**\s*([^,;\n|]{1,60})/g)) {
    if (/\b(?:not|no|none|unknown|ask|request)\b|^\W*n\/a/i.test(value)) continue;
    const said = value.toLowerCase().replace(/^\W+|\W+$/g, '').slice(0, 20);
    const words = label.trim().toLowerCase().split(/\s+/);
    for (let n = words.length; n > 0 && said; n--) {
      const name = words.slice(0, n).join(' ');
      if (name.length < 4) break;
      const found = new RegExp(`\\b${literal(name)}\\b\\s*:?\\s*${NOT_GIVEN}`).exec(page);
      if (!found) continue;
      if (!new RegExp(`\\b${literal(name)}\\b.{0,40}?(?:^|\\W)${literal(said)}(?:\\W|$)`).test(page)) return found[0];
      break;
    }
  }
  return null;
}

/** Whether these words only repeat findings already saved: the same numbers, and hardly a word that is new. */
export function savedBefore(findings: readonly string[], text: string): boolean {
  const words = (value: string) => new Set(value.toLowerCase().match(/[\d.,]*\d|[^\s\d.,:;()*"'—-]+/g) ?? []);
  const known = words(findings.join(' '));
  const now = [...words(text)];
  const fresh = now.filter(word => !known.has(word));
  return now.length >= 4 && now.some(word => /\d/.test(word)) && !fresh.some(word => /\d/.test(word)) && fresh.length <= now.length * 0.15;
}

/** The button of this page's filter panel, when it is closed and was never pressed, as `[62] "Filters (3)"`. */
function closedFilterPanel(context: AgentContext): string | null {
  for (const [index, node] of context.promptState?.selectorMap ?? []) {
    const label = (node.attributes?.['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
    const name = controlName(label);
    if (!/filter|refine/.test(name) || !PANEL_OPENER.test(name) || node.attributes?.['aria-expanded'] === 'true' || inPageFrame(node)) continue;
    return context.recentActions.some(action => action.toLowerCase().includes(name)) ? null : `[${index}] "${label}"`;
  }
  return null;
}

const pageHere = (context: AgentContext) => pagePath(context.promptState?.url ?? '');
/** The words of a requirement or a control's label, "graduate-level" being two of them. */
const labelWords = (text: string) => informationWords(text.replace(/-/g, ' '));
/** A control's label without its count, which changes with every filter: "Graduate (637)" is "graduate". */
export const controlName = (label: string) => label.replace(/\s*\(?[\d,.]+\+?\)?\s*$/, '').trim().toLowerCase();

const buttonNames = (context: AgentContext): string[] =>
  [...(context.promptState?.selectorMap.values() ?? [])]
    .filter(node => /^(button|summary)$/i.test(node.tagName ?? '') || /^(button|combobox)$/.test(node.attributes?.role ?? ''))
    .map(node => controlName((node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ')));

/** Notes a sort the task chose, with what the button that opened the menu read before it. */
export function noteSortChosen(context: AgentContext, opener: string, label: string): void {
  if (SORT_EVIDENCE.test(label) && opener && controlName(opener) !== controlName(label))
    context.sortChosen = { page: pageHere(context), label: controlName(label), before: controlName(opener), shown: false };
}

/**
 * The chosen sort, when the site has put its button back to what it read before: choosing a filter resets the sort on many
 * shops. Live, "Price - Low to High" went back to "Bestselling" with the size filter, and the first item was bought as the
 * cheapest. Only a button seen reading the choice counts: one that always reads "Sort" says nothing.
 */
export function sortReset(context: AgentContext): string | null {
  const sort = context.sortChosen;
  if (!sort?.shown || sort.page !== pageHere(context) || !(context.requirements ?? []).some(item => wantsExtreme(item.requirement))) return null;
  const names = buttonNames(context);
  return names.includes(sort.before) && !names.some(name => name.includes(sort.label)) ? sort.label : null;
}

/** Notes, at each page read, the unused control of this page for every requirement still pending. */
export function rememberControls(context: AgentContext): void {
  const sort = context.sortChosen;
  if (sort && sort.page === pageHere(context) && buttonNames(context).some(name => name.includes(sort.label))) sort.shown = true;
  for (const unused of unusedControls(context, '')) {
    const [, requirement, label] = /^"(.*)": \[\d+\] "(.*)"$/.exec(unused) ?? [];
    // Only a box or option left unticked is a filter surely not applied: a menu may show its choice in ways not read here
    // (three of four live warnings named a menu already set).
    const { type = '', role = '' } = context.promptState?.selectorMap.get(Number(/\[(\d+)\]/.exec(unused)?.[1]))?.attributes ?? {};
    if (!requirement || !/^(checkbox|radio|option|menuitemcheckbox|menuitemradio)$/.test(role || type)) continue;
    const page = context.seenControls.get(pageHere(context)) ?? new Map<string, string>();
    context.seenControls.set(pageHere(context), page.set(requirement, label));
  }
}

/** A control that was pressed or set is no longer a skipped one. */
export function forgetControl(context: AgentContext, label: string): void {
  for (const page of context.seenControls.values())
    for (const [requirement, seen] of page) if (controlName(seen) === controlName(label)) page.delete(requirement);
}

/**
 * Requirements called applied on what the items say, while this page had a control of that name that nobody used, as
 * `"Graduate (637)" for "graduate-level"`. Live, a class list was answered from the two courses in view after its level
 * filter had scrolled away.
 */
export function skippedControls(context: AgentContext, requirements: PlannerRequirement[]): string[] {
  const seen = context.seenControls.get(pageHere(context));
  return requirements.flatMap(item => {
    const label = item.status === 'applied' ? seen?.get(item.requirement) : undefined;
    return label && !NAMES_CONTROL.test(item.evidence ?? '') ? [`"${label}" for "${item.requirement}"`] : [];
  });
}

/**
 * The closed sections and menus of this page that were never opened, by name. Live, "Permanent" and "GS-12" were called
 * applied because the jobs in view said so, twice, beside a closed "Job type" and "Pay" nobody had looked into.
 */
export function unopenedSections(context: AgentContext): string[] {
  const labels = [...(context.promptState?.selectorMap.values() ?? [])].flatMap(node => {
    if (node.attributes?.['aria-expanded'] !== 'false' || node.tagName?.toLowerCase() === 'input' || inPageFrame(node)) return [];
    const label = (node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
    const opened = context.recentActions.some(action => action.toLowerCase().includes(label.toLowerCase()));
    // A question is an entry of a page's FAQ, and an article's sources are no filter either.
    return !label || label.length > 40 || opened || /\?$|^(?:sources?|references?|footnotes?|faqs?|disclaimers?|citations?)$/i.test(label) || /^(?:show|see|view|read) (?:\d+ )?(?:more|less)\b/i.test(label) || ACCOUNT_ACTION.test(label) ? [] : [label];
  });
  return [...new Set(labels)].slice(0, 12);
}

/** What a condition's own values are called on a filter: "less than 25 miles" shares no word with "Distance". */
const KINDS: Array<[RegExp, RegExp]> = [
  [/\b\d+ ?(?:miles?|mi|km|kilomet(?:er|re)s?)\b/i, /^(?:distance|radius|within)\b/i],
  [/[$€£₹]\s?\d|\b\d+ (?:dollars|euros|pounds)\b/i, /^price(?: range)?$/i],
  [/\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/i, /^days?(?: of (?:the )?week)?$|^meeting days?$/i],
  [/\b\d(?:\.\d)? ?(?:\+ ?)?stars?\b/i, /^(?:customer |guest |star |user )?(?:ratings?|reviews?)$/i],
];
const sameKind = (requirement: string, label: string) => KINDS.some(([says, names]) => says.test(requirement) && names.test(label));

/** Buttons that act for the user's account rather than narrow a list. */
const ACCOUNT_ACTION = /^\W*(?:re-?post|post|share|follow|like|reply|comment|subscribe|sign ?(?:in|up)|log ?in|remove|delete|report)\b/i;

/**
 * The control of this page that would apply the requirement, as `[index] "label"`: a short control label whose every word
 * the requirement says ("Level" for "beginner level"), or the sort control for a superlative. Null when none is that plain.
 */
export function controlFor(context: AgentContext, item: PlannerRequirement): string | null {
  if (DEED.test(item.requirement.trim())) return null;
  const wanted = labelWords(item.requirement);
  for (const [index, node] of context.promptState?.selectorMap ?? []) {
    const { role = '', type = '' } = node.attributes ?? {};
    const tag = node.tagName?.toLowerCase() ?? '';
    if (!CONTROL_ROLE.test(role) && !/^(button|select|summary)$/.test(tag) && role !== 'button' && !/^(checkbox|radio)$/.test(type)) continue;
    if (inPageFrame(node)) continue;
    const label = (node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
    // A native select has no text of its own: its choices say whether it sorts.
    if (!label && tag === 'select' && wantsExtreme(item.requirement) && SORT_EVIDENCE.test(`${node.attributes.value ?? ''} ${node.attributes.options ?? ''}`)) return `[${index}] "${(node.attributes.value ?? 'sort').slice(0, 30)}"`;
    // "FIND JOBS" sends a search; it is no choice of "permanent job type".
    if (!label || label.length > 30 || ACCOUNT_ACTION.test(label) || /^\W*(?:find|search|browse|see|view)\b/i.test(label)) continue;
    const has = [...labelWords(label)];
    // A tab named "Reviews" is a part of the page, not a rating filter (live, it was named as one in three runs).
    if ((has.length > 0 && has.every(word => wanted.has(word))) || (role !== 'tab' && sameKind(item.requirement, label)) || (wantsExtreme(item.requirement) && SORT_CONTROL.test(label))) return `[${index}] "${label}"`;
  }
  return null;
}

/**
 * Applied requirements whose recorded evidence the current page still shows. Leaving such a page (going back, reloading)
 * removes what it shows, so what is applied is checked here rather than by navigating away to look.
 */
export function appliedOnPage(context: AgentContext, requirements: PlannerRequirement[]): PlannerRequirement[] {
  const page = evidenceHaystack(context);
  if (page === null) return [];
  return requirements.filter(item => {
    if (item.status !== 'applied' || !item.evidence) return false;
    const values = evidenceValues(item.evidence);
    return values.length > 0 && values.some(value => holds(page, value));
  });
}

/**
 * Applied requirements whose only evidence is the search or the results' own text, not a filter, sort or selection the
 * site applied. Search text does not filter results: a live run typed a make and model into the search box and marked
 * both applied because "Search results show" them.
 */
export function searchOnlyEvidence(requirements: PlannerRequirement[]): PlannerRequirement[] {
  return requirements.filter(isSearchOnly);
}

/** Evidence that describes what the page's items look like (values seen in them), which says nothing about a control. */
const DESCRIBES_ITEMS = /\b(search(es|ed|ing)?|results?|listings?|matches|titles?|shown|showing|shows|displayed|visible|listed|appear(s|ing)?|e\.g\.|for example|all (the )?(items|prices|products|listings))\b/i;
/** The page of the one item chosen: 'File page shows "MP4"' settles it for that item, whatever the list was filtered by (live). */
const ITEM_PAGE = /\b(?:file|item|product|details?|article|recipe|job|property|event|course|profile|paper|book|movie|hotel|vehicle)(?:'s)?(?: own)? page\b/i;
/** Evidence that names a control or its state: a filter, sort, selection, field, slider or an address parameter. */
const NAMES_CONTROL =
  /\b(filter(s|ed)?|sort(ed)?|selected|checked|chip|facet|option|toggle|refine(d|ment)?|url|parameter|field|input|slider|dropdown|menu|control|button|checkbox|radio|min(imum)?|max(imum)?|set to|applied)\b|[\w-]+=\S/i;

/**
 * An applied requirement whose evidence only describes the items: a live run marked "under $40" applied because "prices
 * shown are under $40 (e.g. $8.99, $9.99)" on a list sorted cheapest first, where every price-ceiling looks met and no
 * ceiling was set. Values read off the results are not a filter the site applied.
 */
function isSearchOnly(item: PlannerRequirement): boolean {
  return item.status === 'applied' && !!item.evidence && DESCRIBES_ITEMS.test(item.evidence) && !NAMES_CONTROL.test(item.evidence) && !ITEM_PAGE.test(item.evidence);
}

/** A requirement naming a range: a number with a bound word, or two numbers with a dash between them. */
const RANGE =
  /\b(under|below|over|above|between|less|fewer|more|greater|least|most|up to|starting|after|before|within|max|maximum|min|minimum|or (?:more|less|higher|lower|older|newer)|and up|plus)\b|\d\s*[-–—]\s*\d|\d\s*\+/i;
/** Evidence that names the site's own ordering: a sort control, or a sort parameter in the address. */
const SORT_EVIDENCE = /\b(?:low|high|old|new|cheap)(?:est)?\b.{0,10}\b(?:to (?:low|high|old|new)|first)(?:est)?\b|\b(sort(ed|ing)?|order(ed|ing)?|rank(ed|ing)?|relevance)\b|\b(sort|order|orderby|sortby)[\w-]*=/i;
/** Evidence that names an address parameter, whatever it is called: the site applied something, and it is in the URL. */
const URL_EVIDENCE = /[\w.[\]-]+=[^\s&,;)"”]+/;

/**
 * Applied requirements whose evidence does not show what was applied *exactly*: a range requirement whose evidence does
 * not name its own bound values (nor an address parameter), or a superlative ("cheapest", "newest", "highest rated")
 * whose evidence names no sort control and no address parameter. Online-Mind2Web's largest failure class is filters
 * applied loosely — "2001 to 2012" accepted for "2004 to 2012" — and an evidence line that repeats the requirement in
 * words is exactly what a loose filter looks like from here.
 */
export function inexactFilterEvidence(requirements: PlannerRequirement[]): PlannerRequirement[] {
  return requirements.filter(isInexact);
}

function isInexact(item: PlannerRequirement): boolean {
  if (item.status !== 'applied') return false;
  const evidence = item.evidence ?? '';
  if (URL_EVIDENCE.test(evidence)) return false;
  if (wantsExtreme(item.requirement)) {
    // How recent something is shows in its date: "Most recent update: Sep 2026" was sent back for want of a sort (live).
    const dated = /\b(?:latest|newest|most recent|recent)\b/i.test(item.requirement) && !/\b(?:sort|order)/i.test(item.requirement) && /\b20\d\d\b/.test(evidence);
    return !dated && !SORT_EVIDENCE.test(evidence);
  }
  const bounds = [...numbersIn(item.requirement)];
  if (bounds.length === 0) return false;
  const named = numbersIn(evidence);
  if (RANGE.test(item.requirement)) return !bounds.every(bound => named.has(bound));
  // A ZIP code, a year or a price the task names is applied only where the evidence carries it: "zip 75228" evidenced
  // by "Dallas, Texas entered in city and state controls" searched a city instead (live Online-Mind2Web). Numbers under
  // three digits ("3 nights", "2 adults") are left alone: their evidence is often a date or a word.
  const exact = [...numbersIn(item.requirement.replace(/\([^)]*\)/g, ' '))].filter(number => number.replace(/\D/g, '').length >= 3);
  // Few sites write the year of a day they show: "Jan 03, 1:00 PM" was sent back for "Sunday, January 3, 2027" (live).
  const day = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? 0?(\d{1,2})\b|\b0?(\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
  const dayOf = (text: string) => { const found = day.exec(text); return found && `${found[1] ?? found[4]} ${found[2] ?? found[3]}`.toLowerCase(); };
  const sameDay = dayOf(item.requirement) !== null && dayOf(item.requirement) === dayOf(evidence);
  return exact.some(number => !named.has(number) && !(sameDay && /^20\d\d$/.test(number) && !/\b20\d\d\b/.test(evidence)));
}

/** One thing wrong with an applied requirement's evidence, in the order `requirementProblem` reports them. */
export type RequirementProblem = 'stale' | 'self-written' | 'search-only' | 'inexact' | 'unevidenced' | 'unquoted';

/**
 * A requirement that is reading or working something out, not a constraint the page applies: nothing on the page shows
 * it, so the findings carry it. Refusing it for want of page evidence sent back a correct answer and the rewrite got the
 * comparison wrong (live E10: "Find who was born first and last").
 */
const READ_OR_DERIVE = /^(list|find|count|tell|compare|note|get|read|record|calculate|compute|work out|identify|report|name|give|determine|check|collect|gather|extract|look up|sum|total|add up|rank|pick|choose|decide|answer)\b/i;

/**
 * Evidence that is only an address parameter the agent typed itself, by a name no page of the site had used before: a site
 * ignores what it does not know. Live, "review_type=negative&playtime=over100" changed nothing on the page and was quoted
 * as both filters applied, and "duration=11-14,15-21,22-inf" set the first of the three.
 */
function isSelfWritten(context: AgentContext, item: PlannerRequirement): boolean {
  if (item.status !== 'applied') return false;
  // Words quoted from the page speak for themselves; the parameter put in quotes is still only the parameter.
  if (/["“][^"”=]+["”]/.test((item.evidence ?? '').replace(/["“][^"”]*=[^"”]*["”]/g, ''))) return false;
  const names = [...(item.evidence ?? '').matchAll(/([\w.[\]-]+)=[^\s&,;)"”]+/g)].map(match => match[1].toLowerCase());
  if (names.length === 0) return false;
  const typed = (context.history?.history ?? []).flatMap(step => {
    const actions: Record<string, { url?: string }>[] = step.modelOutput ? JSON.parse(step.modelOutput).action : [];
    return actions.flatMap(action => (action.go_to_url?.url ? [action.go_to_url.url.toLowerCase()] : []));
  });
  const has = (text: string, name: string) => text.includes(`?${name}=`) || text.includes(`&${name}=`);
  const pages = [...(pagesSeen.get(context) ?? [])];
  return names.every(name => {
    if (!typed.some(url => has(url, name))) return false;
    const first = pages.findIndex(([url]) => has(url.toLowerCase(), name));
    return first >= 0 && typed.some(url => has(url, name) && pagePath(url) === pagePath(pages[first][0].toLowerCase())) && !pages.slice(0, first).some(([, text]) => has(text.toLowerCase(), name));
  });
}

/** The numbers a requirement allows, as [from, to] with whether the ends count; null when it names no range. */
function rangeOf(requirement: string): { fits: (low: number, high: number) => boolean } | null {
  const text = requirement.replace(/(\d),(?=\d{3}\b)/g, '$1');
  const between = /(\d+(?:\.\d+)?)\D{0,8}(?:-|–|—|\bto\b|\band\b)\D{0,4}(\d+(?:\.\d+)?)/i.exec(text);
  if (between) return { fits: (low, high) => low >= Number(between[1]) && high <= Number(between[2]) };
  const number = Number(/\d+(?:\.\d+)?/.exec(text)?.[0] ?? NaN);
  if (Number.isNaN(number)) return null;
  if (/\b(?:more|greater|longer|larger) than\b|\b(?:over|above)\b/i.test(text)) return { fits: low => low > number };
  if (/\bat least\b|\bminimum\b|\bor (?:more|higher|longer|above|up)\b|\d\s*\+/i.test(text)) return { fits: low => low >= number };
  if (/\b(?:less|fewer|shorter|smaller) than\b|\b(?:under|below)\b/i.test(text)) return { fits: (_, high) => high < number };
  if (/\bat most\b|\bmaximum\b|\bup to\b|\bor (?:less|fewer|lower|below)\b/i.test(text)) return { fits: (_, high) => high <= number };
  return null;
}

/**
 * The other choices of a list that fit the range a requirement asks for, once one of them was picked: "9 Days" and "14 Days"
 * after "8 Days" for "at least 8 days". Live, one box was ticked for the whole range and the rest of it never looked at.
 */
export function restOfRange(context: AgentContext, state: BrowserState, picked: string): { requirement: string; labels: string[] } | null {
  // The count beside a choice is not part of it, and one that says "& up" covers the rest by itself.
  const plain = (label: string) => label.replace(/\s*\([\d,]+\)\s*$/, '').replace(/\s+/g, ' ').trim();
  const shape = (label: string) => label.replace(/\d+(?:[.,]\d+)*/g, '#').replace(/#\s*[-–—]\s*[$€£]?#/, '#').replace(/s\b/gi, '').toLowerCase();
  const interval = (label: string): [number, number] | null => {
    const numbers = (label.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
    return numbers.length === 1 || numbers.length === 2 ? [numbers[0], numbers[numbers.length - 1]] : null;
  };
  const chosen = plain(picked);
  const own = interval(chosen);
  if (!own || chosen.length > 30 || /\bup\b|\+|\bmore\b|\bover\b|\babove\b|\bunder\b|\bless\b/i.test(chosen)) return null;
  for (const { requirement } of context.requirements ?? []) {
    const range = rangeOf(requirement);
    if (!range?.fits(...own)) continue;
    const labels = [...state.selectorMap.values()].flatMap(node => {
      const { type = '', role = '' } = node.attributes ?? {};
      const choice = /^(checkbox|button|option|menuitemcheckbox|link)$/;
      if ((role || type) && !choice.test(role) && !choice.test(type) && node.tagName?.toLowerCase() !== 'button') return [];
      if (['checked', 'aria-checked', 'aria-pressed', 'aria-selected'].some(name => node.attributes[name] === 'true')) return [];
      const label = plain(node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(3));
      const numbers = interval(label);
      return label !== chosen && shape(label) === shape(chosen) && numbers && range.fits(...numbers) ? [label] : [];
    });
    if (labels.length > 0) return { requirement, labels: [...new Set(labels)].slice(0, 8) };
  }
  return null;
}

const choiceKey = (context: AgentContext, node: DOMElementNode) =>
  `${pageHere(context)}|${node.attributes['aria-label'] ?? node.attributes.name ?? ''}|${node.attributes.options ?? ''}`;

/** Notes what a dropdown was set to, for `choicesReset`. */
export function noteDropdownChoice(context: AgentContext, node: DOMElementNode | undefined, text: string): void {
  if (node?.attributes.options) context.dropdownChoices.set(choiceKey(context, node), text.trim());
}

/**
 * Dropdowns of this page that no longer hold what this task set them to, as `"Unlimited" (now "30 Sec.")`. A form opened again
 * comes back with its defaults: live, a quiz taken a second time ran with 30 seconds a question instead of unlimited.
 */
export function choicesReset(context: AgentContext, state: BrowserState): string[] {
  return [...state.selectorMap.values()].flatMap(node => {
    const set = node.attributes?.options ? context.dropdownChoices.get(choiceKey(context, node)) : undefined;
    const now = (node.attributes?.value ?? '').trim();
    if (!set || !now || now.toLowerCase().includes(set.toLowerCase()) || set.toLowerCase().includes(now.toLowerCase())) return [];
    context.dropdownChoices.delete(choiceKey(context, node));
    return [`"${set}" (now "${now.slice(0, 60)}")`];
  });
}

/** Choices a form offers side by side of which a task can only mean one. */
const OPPOSITES: [RegExp, RegExp][] = [
  [/\bone[ -]?way\b/i, /\b(?:return|round[ -]?trip)\b/i],
  [/\b(?:to rent|for rent|to let|rentals?|rent)\b/i, /\b(?:buy|for sale|purchase)\b/i],
];
const CHOSEN = ['highlighted', 'aria-selected', 'aria-checked', 'aria-pressed', 'checked'];

/**
 * The option the task names when the page stands on its opposite, as `[9] "One way", not "Return"`. Live, a one-way ferry
 * was searched with "Return" selected twice: the plan's own list of requirements had left "one-way" out.
 */
export function oppositeChosen(state: BrowserState, task: string): string | null {
  const options = [...state.selectorMap].map(([index, node]) => ({
    index,
    label: (node.attributes?.['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim(),
    chosen: CHOSEN.some(name => node.attributes?.[name] === 'true'),
  })).filter(({ label }) => label && label.length <= 20);
  for (const [one, other] of OPPOSITES) {
    for (const [wanted, against] of [[one, other], [other, one]]) {
      if (!wanted.test(task) || against.test(task)) continue;
      const right = options.filter(({ label }) => wanted.test(label));
      const wrong = options.find(({ label, chosen }) => chosen && against.test(label));
      if (wrong && right.length && !right.some(({ chosen }) => chosen)) return `[${right[0].index}] "${right[0].label}", not "${wrong.label}"`;
    }
  }
  return null;
}

const PLANNED_CONTROL = /^\W*(?:now |then |first,? )?(?:click|press|open|select|tick|check|choose|expand|use|apply)\b[^'"“‘]{0,40}['"“‘]([^'"”’]{2,40})['"”’]/i;

const PLANNED_MOVE = /^\W*(?:now |then |first,? )?(?:go (?:back )?to|return to|switch (?:back )?to|navigate (?:back )?to|open)\b/i;

/** Whether the plan's next step is to go somewhere: a claim about this page is no answer to it (9 runs, all but 4 wrong). */
export const plansMove = (goal: string): boolean => PLANNED_MOVE.test(goal);

/**
 * The list address a typed one came from, when the typed one is that list with some of its filters missing: live, a list
 * reopened by hand lost "must have a garden" and the next item was picked without it. Null when nothing was left out.
 */
export function filteredList(context: AgentContext, typed: string): string | null {
  const parse = (url: string) => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  };
  const asked = parse(typed);
  const here = parse(context.promptState?.url ?? '');
  const samePage = (a: URL, b: URL) => a.host === b.host && a.pathname === b.pathname;
  if (!asked || !here || samePage(asked, here) || [...asked.searchParams].length === 0) return null;
  const list = [...(context.history?.history ?? [])].reverse().map(step => parse(step.state.url)).find(url => url && samePage(url, asked));
  // Back to the first page of a list leaves out its page number, and nothing else.
  const left = [...(list?.searchParams.keys() ?? [])].filter(name => !asked.searchParams.has(name) && !/^(?:p|pg|page|start|offset|from)$/i.test(name));
  if (!list || left.length === 0) return null;
  return [...asked.searchParams].every(([name, value]) => list.searchParams.getAll(name).includes(value)) ? list.href : null;
}

/** The control the plan's next step names, lowercased; empty when it names none. */
export const plannedControl = (goal: string): string => PLANNED_CONTROL.exec(goal)?.[1].trim().toLowerCase() ?? '';

/**
 * Whether the plan's next step starts with a control this page shows and nothing used it yet. Live, "Click the 'Job type'
 * filter" was answered with the old claim again, and the task ended unfiltered: 10 of 147 such plans in saved runs.
 */
export function plansControl(context: AgentContext, goal: string): boolean {
  const name = plannedControl(goal);
  if (!name || context.recentActions.some(action => action.toLowerCase().includes(name))) return false;
  return [...(context.promptState?.selectorMap.values() ?? [])].some(node =>
    node.tagName?.toLowerCase() !== 'a' && `${node.attributes?.['aria-label'] ?? ''} ${node.getAllTextTillNextClickableElement(2)}`.toLowerCase().includes(name));
}

/**
 * Unticked boxes on this page that would apply a requirement called applied from what the items say, as
 * `[31] "Full-time (58)" for "full-time jobs"`: a filter section was opened and its choice never made.
 */
export function untickedChoices(context: AgentContext, requirements: PlannerRequirement[]): string[] {
  return requirementProblems(context, requirements).flatMap(({ item, problem }) => {
    if (!/^(?:search-only|self-written|unquoted)$/.test(problem)) return [];
    const control = controlFor(context, item);
    const node = control ? context.promptState?.selectorMap.get(Number(control.slice(1, control.indexOf(']')))) : undefined;
    const { type = '', role = '' } = node?.attributes ?? {};
    const set = ['checked', 'aria-checked', 'aria-selected'].some(name => node?.attributes[name] === 'true');
    return !set && (/^(?:checkbox|radio)$/.test(type) || /^(?:checkbox|radio|menuitemcheckbox|menuitemradio|option|switch)$/.test(role)) ? [`${control} for "${item.requirement}"`] : [];
  });
}

/** Whether another page of the site in front did load in this task: one refused page is then not a refused site. */
export function siteLoadedElsewhere(context: AgentContext): boolean {
  const here = context.promptState?.url ?? '';
  return [...(pagesSeen.get(context) ?? [])].some(([url, text]) => url !== here && sameBrand(hostOf(url), hostOf(here)) && text.length > 400 && !BLOCKED_PAGE.test(text));
}

/** What one applied requirement is a problem for, on a page already read; null when it is not. */
/**
 * Evidence that reports the agent narrowing the results itself, with nothing quoted from the page: "Filtered Tuesday
 * classes (Tu and Tu, Th) from matching results" stood for a day filter the site offered and nobody set (live
 * Online-Mind2Web, a course search). A description of a control ("the Blue swatch is selected") is not this.
 */
const SELF_FILTERED =
  /\b(?:filtered|sorted|picked|narrowed|checked|scanned|went through|selected)\b[^.]{0,80}\b(?:from|among|in|out of)\s+(?:the\s+)?(?:matching\s+|search\s+|listed\s+|returned\s+)?(?:results|list|listings|entries|courses|items)\b|\bmanually\b|\bby (?:reading|reviewing|scanning|checking)\b/i;

/**
 * Evidence that opens by reporting the agent's own act ("Verified Tuesday schedules from course details", live, the
 * same task on the next run) says what was done, not what the page shows. Page text that starts this way is quoted.
 */
const AGENT_REPORT =
  /^\s*(?:i\s+|we\s+)?(?:have\s+)?(?:verified|confirmed|checked|filtered|reviewed|scanned|inspected|examined|identified|looked|went|narrowed|picked|matched|compared|determined|ensured|observed|noted|found|made sure)\b/i;

function isSelfFiltered(item: PlannerRequirement): boolean {
  if (item.status !== 'applied' || !item.evidence || READ_OR_DERIVE.test(item.requirement.trim())) return false;
  return evidenceValues(item.evidence).length === 0 && (SELF_FILTERED.test(item.evidence) || AGENT_REPORT.test(item.evidence));
}

/**
 * Values this task picked from a list (a dropdown option, or the suggestion clicked for what was just typed) and then
 * submitted: the page in front is at another address than the one they were picked on. The site took such a value, so
 * the results naming it are its work, not the search box's.
 */
function submittedChoices(context: AgentContext): string[] {
  const url = context.promptState?.url;
  const choices: string[] = [];
  let typed: { text: string; url: string } | null = null;
  for (const step of context.history?.history ?? []) {
    const actions: Record<string, { text?: string; target?: string; choice?: string }>[] = step.modelOutput ? JSON.parse(step.modelOutput).action : [];
    actions.forEach((action, i) => {
      if (!step.result[i]?.executed || step.result[i].error) return;
      const [name, args] = Object.entries(action)[0];
      const suggested = name === 'click_element' && typed?.url === step.state.url && args.target?.toLowerCase().includes(typed.text);
      const picked = name === 'select_dropdown_option' ? args.text : name === 'apply_filter' ? args.choice : suggested ? args.target : '';
      if (picked && step.state.url !== url) choices.push(picked.replace(/\s+/g, ' ').trim().toLowerCase());
      // A suggestion under a search box only completes the query: picking it is still searching.
      const box = step.result[i].interactedElement?.attributes;
      const search = box?.type === 'search' || box?.role === 'searchbox' || /search/i.test(`${box?.placeholder} ${box?.['aria-label']} ${box?.name}`);
      typed = name === 'input_text' && args.text && !search ? { text: args.text.toLowerCase(), url: step.state.url } : null;
    });
  }
  return choices;
}

/**
 * Whether a choice carries every word the requirement says something with, in any order: "airport Raleigh-Durham
 * International" is the option "Raleigh-Durham International Airport" (live Haiku run, sent back as search-only).
 */
function namesEveryWord(choice: string, requirement: string): boolean {
  const wanted = informationWords(requirement);
  const has = informationWords(choice);
  return wanted.size > 0 && [...wanted].every(word => has.has(word));
}

/** Whether a submitted choice is what the requirement and its evidence both name, with every number the requirement sets. */
function wasChosen(choices: string[], item: PlannerRequirement): boolean {
  if (item.status !== 'applied' || !item.evidence) return false;
  const [requirement, evidence] = [item.requirement.toLowerCase(), item.evidence.toLowerCase()];
  return choices.some(
    choice =>
      choice.length >= 3 &&
      (holds(requirement, choice) || namesEveryWord(choice, requirement)) &&
      holds(evidence, choice) &&
      [...numbersIn(requirement)].every(number => numbersIn(choice).has(number)),
  );
}

/** The words of a sort or filter control, in the commonest languages; "sort" also covers sortieren, sorteren and sortera. */
const OFFERS_SORT = /sort|filt|refine|\border(?:ed)? by\b|\brank(?:ed)? by\b|trier|ordenar|ordina|сортир|排序|筛选|篩選|並べ替え|정렬/i;

/**
 * Whether no page this task read offers a sort or a filter: "cheapest" can only be met there by comparing the items, so
 * asking for the sort control sends a finished task looking for one (live: a refurbished-products list, 3 steps).
 */
function noSortOffered(context: AgentContext): boolean {
  const seen = [...(pagesSeen.get(context)?.values() ?? [])];
  return seen.length > 0 && !seen.some(text => OFFERS_SORT.test(text));
}

/**
 * Whether the task pressed a control named by the superlative itself: "Replies" and "All time" for "most replies of all
 * time" are the site's own sort, whatever words the evidence used (live, a finished task sent back for its sort).
 */
function sortPressed(context: AgentContext, item: PlannerRequirement): boolean {
  const wanted = informationWords(item.requirement);
  return (context.history?.history ?? []).some(step => {
    const actions: Record<string, { text?: string; target?: string; choice?: string }>[] = step.modelOutput ? JSON.parse(step.modelOutput).action : [];
    return actions.some((action, i) => {
      if (!step.result[i]?.executed || step.result[i].error) return false;
      // Ticking "Apartment" does not sort for "the cheapest apartment".
      const { type = '', role = '' } = step.result[i].interactedElement?.attributes ?? {};
      if (/^(checkbox|radio)$/.test(type) || /^(checkbox|radio)$/.test(role)) return false;
      const [name, args] = Object.entries(action)[0] ?? [];
      const label = name === 'click_element' ? args?.target : name === 'select_dropdown_option' ? args?.text : name === 'apply_filter' ? args?.choice : '';
      const has = informationWords(label ?? '');
      return has.size > 0 && [...has].every(word => wanted.has(word));
    });
  });
}

/**
 * A requirement that is something to do once, not something a filter keeps applied. Live, "add to cart" with the evidence
 * "Item added to cart dialog visible" was sent back as no filter, naming the page's "Add to cart" button as the control to
 * use, and the item was nearly bought twice. Whether it happened is for the checks of the cart and of claimed actions.
 */
const DEED = /^(?:open\b(?! (?:now|today|tomorrow|until|till|late|to|on|at|for|source|air|\d))|visit|click|go to|skip|ignore|add|put|buy|purchase|send|submit|delete|remove|upload|subscribe|calculate|compute|sign (?:in|up|out)|log (?:in|out)|fill (?:in|out)|(?:take|complete|answer|play|watch|create|write|start|finish|download|post) (?:a|an|the|all|my|your|it|this|that))\b/i;

/**
 * Whether the page itself shows a control of that name set: a ticked box, a chosen radio button, a pressed button, or a
 * radio button this task pressed on a form since sent. That outweighs whatever words the evidence used (live, "sex: boy"
 * with "Boy" chosen, and "brand LG" with "LG" ticked, were both sent back). A number the requirement sets must be in it.
 */
function setOnPage(context: AgentContext, item: PlannerRequirement): boolean {
  if (item.status !== 'applied' || wantsExtreme(item.requirement)) return false;
  const wanted = item.requirement.toLowerCase();
  const names = (label: string) => {
    const name = controlName(label.replace(/\s+/g, ' ').trim()).replace(/ (?:checkbox|radio)$/, '');
    return name.length > 1 && holds(wanted, name) && [...numbersIn(wanted)].every(number => numbersIn(name).has(number));
  };
  const chosen = [...(context.promptState?.selectorMap?.values() ?? [])].some(node =>
    ['checked', 'aria-checked', 'aria-pressed'].some(name => node.attributes?.[name] === 'true') && !inPageFrame(node) &&
    names(node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(2)));
  return chosen || (context.history?.history ?? []).some(step => step.result.some(result => {
    const { type, role, 'aria-label': label } = result.interactedElement?.attributes ?? {};
    return !!result.executed && !result.error && (type === 'radio' || role === 'radio') && names(label ?? '');
  }));
}

const QUERY_PARAM = /^(?:q|query|s|k|kw|keywords?|search\w*|text|term|_nkw|field-keywords)$/i;

/**
 * Whether the address in front carries, outside its search words, what both the requirement and its evidence name: a
 * quote "Currently searching winter courses" beside "filter-term-Winter=on" is the site's filter at work (live).
 */
function inAddress(context: AgentContext, item: PlannerRequirement): boolean {
  const address = context.promptState?.url ?? '';
  if (!URL.canParse(address)) return false;
  const set = [...new URL(address).searchParams].filter(([name]) => !QUERY_PARAM.test(name)).map(pair => pair.join(' ').replace(/[-_.]/g, ' ')).join(' ');
  const [has, said] = [informationWords(set), informationWords(item.evidence ?? '')];
  return [...informationWords(item.requirement)].some(word => has.has(word) && said.has(word)) && [...numbersIn(item.requirement)].every(number => numbersIn(set).has(number));
}

/**
 * Whether the task never searched and no page of it offers a filter or sort: what an article says, or a calculator shows
 * for the values sent to it, is then the evidence, and there is no filter to ask for (live, a list of cities on an
 * eclipse page and a baby's percentiles, each sent back twice).
 */
function nothingToFilter(context: AgentContext): boolean {
  const steps = context.history?.history ?? [];
  const searched = steps.some(step => {
    const actions: Record<string, unknown>[] = step.modelOutput ? JSON.parse(step.modelOutput).action : [];
    return actions.some((action, i) => {
      if ('search_web' in action || 'apply_filter' in action) return true;
      const box = step.result[i]?.interactedElement?.attributes;
      return 'input_text' in action && (!box || box.type === 'search' || box.role === 'searchbox' || /search/i.test(`${box.placeholder} ${box['aria-label']} ${box.name}`));
    });
  });
  return steps.length > 0 && !searched && !(context.promptState?.url ?? '').includes('?') && noSortOffered(context);
}

function problemOn(context: AgentContext, page: string | null, choices: string[], item: PlannerRequirement): RequirementProblem | null {
  if (item.status === 'applied' && !item.evidence?.trim()) return READ_OR_DERIVE.test(item.requirement.trim()) ? null : 'unevidenced';
  if (DEED.test(item.requirement.trim())) return null;
  if (setOnPage(context, item)) return null;
  if (page !== null && isGone(context, page, item)) return 'stale';
  if (wasChosen(choices, item)) return null;
  if (isSelfWritten(context, item)) return 'self-written';
  if (isSearchOnly(item) && !(nothingToFilter(context) && !controlFor(context, item) && unopenedSections(context).length === 0) && !inAddress(context, item)) return 'search-only';
  if (isInexact(item) && !(wantsExtreme(item.requirement) && (noSortOffered(context) || sortPressed(context, item)))) return 'inexact';
  if (isSelfFiltered(item)) return 'unquoted';
  // Gate 1's `unconfirmed` goes here, last: a requirement with any of the problems above reports that one instead.
  return null;
}

/**
 * The first problem with one applied requirement's evidence, or null when it has none. First problem wins — the page
 * no longer showing the evidence before the evidence being only the search, and that before the evidence not naming
 * the exact bounds or sort — so a single bad filter costs the task one send-back and not three.
 */
export function requirementProblem(context: AgentContext, item: PlannerRequirement): RequirementProblem | null {
  return problemOn(context, evidenceHaystack(context), submittedChoices(context), item);
}

/** Every requirement with a problem, each with the first problem it has. The page is read once for all of them. */
export function requirementProblems(
  context: AgentContext,
  requirements: PlannerRequirement[],
): { item: PlannerRequirement; problem: RequirementProblem }[] {
  const page = evidenceHaystack(context);
  const choices = submittedChoices(context);
  return requirements.flatMap(item => {
    const problem = problemOn(context, page, choices, item);
    return problem ? [{ item, problem }] : [];
  });
}

/**
 * A word reduced to its stem, so "filter", "filters" and "filtered" count as the same word. A suffix is only dropped
 * when three letters are left: "red" is a colour, not the past tense of "r".
 */
export function stemWord(word: string): string {
  const bare = word.replace(/['’]/g, '');
  const stem = bare.replace(/ies$/, 'y').replace(/(es|s|ed|ing)$/, '');
  return stem.length >= 3 ? stem : bare;
}

/**
 * Words that say nothing about what a page showed: ordinary English, and the words an agent uses to say that it looked
 * (found, results, filters, displayed). An answer whose words are all in here reports the search, not the page.
 */
const PROCESS_WORDS = new Set(
  (
    'the and for with from that this these those there here are was were been has have had not but its your you they them their ' +
    'all any some both each more most other than then also very can could will would should now new per about above below via ' +
    'page website web search result find look show display list filter sort apply select criteria match request available ' +
    'successfully success complete done task current screen browser tab view visible following item option information detail ' +
    'content data user please open navigate click button link top first best according based return which what where when who how ' +
    // Forms whose stem differs from the one above, so they are listed themselves.
    'found applied listing shown'
  )
    .split(' ')
    .map(stemWord),
);

/** The words of a text that say something about the world: stemmed, at least three letters, not a process word. */
function informationWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z][a-z'’-]{2,}/g) ?? [];
  return new Set(words.map(stemWord).filter(word => word.length >= 3 && !PROCESS_WORDS.has(word)));
}

/** The numbers of a text, separators and empty cents aside: "10,000" is "10000", and "$100.00" is "$100". */
function numbersIn(text: string): Set<string> {
  return new Set((text.match(/\d+(?:[.,]\d+)*/g) ?? []).map(number => number.replace(/,/g, '').replace(/\.00?$/, '')));
}

/** An answer claiming the page holds what was asked for, instead of saying what it is. */
const CLAIMS_FOUND = /\b(found|results?|listings?|listed|displayed|display(s|ing) on|shown|showing|(are|is) (on|visible))\b/i;
/** A task asking for a value: a quantity, a price, a rating, a date or a time. */
const ASKS_VALUE =
  /\bhow (?:much|many|long|far|old|big|heavy|tall|wide)\b|\bnumber of\b|\b(price|prices|pricing|cost|costs|fare|fares|fee|fees|rating|ratings|score|scores|total|amount|date|dates|time|times|hours|schedule|distance|duration|percentage|percent|salary|wage|weight|mileage|count|quantity)\b/i;
/** An answer that says plainly the page does not give something. Saying so is an answer, not a gap. */
const NOT_SHOWN =
  /\b(not (?:shown|listed|displayed|available|given|provided|stated|specified|published|offered)|(?:does|do|did) ?n[o']?t (?:show|list|display|give|provide|state|offer)|no longer available|unavailable)\b/i;
/** An answer reporting that nothing matched, however long the description of what was looked for. */
const NONE_MATCHED = /\bno\b[^.]{0,160}\b(?:found|match(?:es|ing)?|available|results?|listed|shown|displayed|posted|present|exists?)\b/i;

/**
 * The answer without the "no …" it repeats from the task ("no health conditions"): the user's own words, not a verdict
 * on what the site has.
 */
function withoutTaskWords(answer: string, task: string): string {
  // "If there is no match, say so" words the verdict itself, which stays in the answer.
  const phrases = task.match(/\bno\s+(?!more\b|less\b|longer\b|fewer\b|such\b|match|results?\b|items?\b|products?\b|listings?\b|records?\b)[a-z][\w'-]*/gi) ?? [];
  return phrases.reduce((text, phrase) => text.replace(new RegExp(`\\b${phrase.replace(/\s+/, '\\s+')}\\b`, 'gi'), ' '), answer);
}

/**
 * A conjunction that starts another thing the task asks for, rather than joining two words of one: it is followed by a
 * question word or by a verb asking for something. "cold and flu forecast" is one ask; "and how to claim" is another.
 * The relative pronouns (which, who, whose) are left out: they continue a description of one thing ("a girl whose
 * current height is 4 feet and whose weight is 55 lbs"), they do not ask for a second.
 */
const NEXT_ASK =
  /[,;]?\s+(?:and|also|then|plus)\s+(?=(?:what|when|where|how|why|find|show|tell|list|get|check|look|see|give|report|browse|search|open|add|compare|display|view|read|include|note)\b)/gi;

/** The word a part opens with to ask for something. It says how to answer, not what about, so it is not part of what. */
const ASK_OPENER =
  /^(?:what|when|where|how|why|find|show|tell|list|get|check|look|see|give|report|browse|search|open|add|compare|display|view|read|include|note)\b\s*/i;

/** The things a task asks for separately; one part when nothing in it joins two asks. */
export function askedParts(task: string): string[] {
  return task
    .split(NEXT_ASK)
    .map(part => part.trim().replace(/^[,;\s]+|[.,;\s]+$/g, ''))
    .filter(Boolean);
}

/**
 * What a done answer leaves out of what the task asked for, read from the two texts alone. Three gaps: an answer that
 * says what was asked for is on the page without naming any of it (live runs finished with "cars are displayed for sale
 * near Kentwood, MI" and "the search returned 67,163 results"), a task asking for a value answered without one (the
 * groomer named, its prices left out), and a task asking for several things of which one is never mentioned ("the
 * Eligibility ... and How it works and how to claim", answered with the eligibility alone). An answer that says plainly
 * the page does not give something has neither of the first two: saying so is the answer.
 */
const NUMBER_WORD = /\b(zero|none|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|dozen|single|once|twice)\b/i;

export function answerGaps(task: string, answer: string): string[] {
  if (!answer.trim()) return [];
  const answerWords = informationWords(answer);
  const gaps: string[] = [];
  const own = withoutTaskWords(answer, task);
  if (!ABSENCE.test(own) && !NOT_SHOWN.test(own) && !NONE_MATCHED.test(own)) {
    const taskWords = informationWords(task);
    const addedWords = [...answerWords].filter(word => !taskWords.has(word));
    const addedNumbers = [...numbersIn(answer)].filter(number => !numbersIn(task).has(number));
    // Only the task's own words back: a count of results is not the results, and "the filters are applied" is no answer.
    if (addedWords.length === 0 && CLAIMS_FOUND.test(answer)) {
      gaps.push('it says what was asked for is on the page without naming any of it');
    }
    // "Ten countries" states a count as surely as "10 countries" does (live F4 was sent back for writing it as the page did).
    const asked = addedNumbers.length === 0 && !NUMBER_WORD.test(answer) ? task.match(ASKS_VALUE)?.[0] : undefined;
    if (asked) gaps.push(`the task asks for ${asked.toLowerCase()} and the answer states no value for it`);
  }
  // A part of the task the answer does not touch at all, not even to say the page does not give it.
  const parts = askedParts(task);
  if (parts.length > 1) {
    const untouched = parts.find(part => {
      const words = [...informationWords(part.replace(ASK_OPENER, ''))];
      return words.length > 0 && !words.some(word => answerWords.has(word));
    });
    if (untouched) gaps.push(`it says nothing about this part of the task: "${untouched}"`);
  }
  return gaps;
}

/** Words in a task that set a constraint on a result: a filter, a sort, a bound, a superlative, a distance. */
const CONSTRAINT_CUES =
  /\b(filter(?:ed|s)?|sort(?:ed)?|order(?:ed)? by|cheapest|lowest|highest|latest|newest|oldest|most (?:popular|viewed|recent|expensive)|between|under|below|over|above|within|at least|at most|up to|no more than|\d+\s?(?:miles?|km|stars?|days?|hours?|bedrooms?|beds?)|rated|rating|and (?:above|up|older|newer))\b/i;

/** Amounts, places in an order and exclusions: conditions too, though a lookup may carry one, so they only prompt a look. */
const AMOUNT_CUES =
  /[$€£¥₹]\s?\d[\d,.]*|\b\d[\d,.]*[\s-]?(?:pounds?|lbs?|kg|gb|tb|pb|people|persons?|users?|adults?|kids|nights?|bottles?|items?)\b|\b(?:first|second|third|last|next|top) (?:\w+ )?\w+|\b(?:hide|exclude|without|except|excluding)\b(?: \w+)?|\bfrom \w+(?: \w+)? to \w+/gi;

/** The words of a task that set conditions, at most four. */
export function conditionCues(task: string): string[] {
  const found = [...(task.match(new RegExp(CONSTRAINT_CUES.source, 'gi')) ?? []), ...(task.match(AMOUNT_CUES) ?? [])];
  return [...new Set(found.map(cue => cue.trim()))].slice(0, 4);
}

/**
 * A done with no requirements listed for a task whose words set constraints: the first plan left the list empty, so
 * nothing was ever checked. 11 of 81 analysed Online-Mind2Web failures had `requirements: []` (a sort, an attribute or
 * a final action never became a requirement).
 */
export function missingRequirements(task: string, requirements: PlannerRequirement[]): boolean {
  return requirements.length === 0 && CONSTRAINT_CUES.test(task);
}

/** Evidence that the constraint was applied and the results came back empty: wording about a result count, not a control. */
const APPLIED_EMPTY = /\b(no (\w+ )?(results?|matches)|no \w+ (are|is|were) available|(0|zero) (results?|matches|items|listings|postings)|nothing match(es|ed)|returned (no|nothing|0)|left (no|0|zero|nothing))\b/i;

/**
 * Requirements the planner closed as impossible, which gets one look-again before the done is accepted. One that was
 * applied and came back empty is left out: a look for another control is pointless, and the absence checks judge the
 * empty answer (live Haiku run, Craigslist: a search that "returned no results found" was sent back and cost 420 s).
 */
export function claimedUnavailable(requirements: PlannerRequirement[]): PlannerRequirement[] {
  return requirements.filter(item => item.status === 'not_available' && !APPLIED_EMPTY.test(item.evidence ?? ''));
}

/** A task whose answer is worked out over several values: a count, a total, an average, or the most or least of them. */
const AGGREGATE_TASK = /\b(how many|count|total|sum|average|mean|most|least|cheapest|dearest|highest|lowest|largest|smallest|biggest|oldest|youngest|earliest|latest|first and last|rank|top \d+|top (three|five|ten))\b/i;

/**
 * An answer that counts, totals or ranks without the task ever calling `calculate`. The small model added per-page counts
 * in its head and got them wrong with every value in its findings (live E12 said 6 for 8, X8 said 8 for 6).
 */
export function uncalculatedAnswer(task: string, answer: string, calculated: boolean, findings: number): boolean {
  // Three or more saved values is when it adds up in its head; one value off a page the site sorted needs no arithmetic.
  return !calculated && findings >= 3 && AGGREGATE_TASK.test(task) && /\d/.test(answer);
}

/** The addresses an answer gives, its list of sources left out. */
export function answerLinks(answer: string): string[] {
  const body = answer.split(/\n[#*\s]*sources?\b/i)[0];
  return [...new Set((body.match(/https?:\/\/[^\s)\]>"'*`]+/g) ?? []).map(url => url.replace(/[.,;:]+$/, '')))];
}

/** A task that asks to be taken somewhere, not only told the address. */
const ASKS_OPEN = /^\W*(?:please |can you |could you )*(?:open|view|visit|go to|take me to|navigate to|bring up|pull up)\b/i;

/**
 * The one address the answer gives for a task that says "open" or "view", when this task never went there. Live, "Open the
 * form for tax year 2022" ended on the list of all years with the right link in the answer and the form never opened.
 */
export function linkNotOpened(context: AgentContext, task: string, answer: string): string | null {
  if (!ASKS_OPEN.test(task) || ABSENCE.test(answer) || GIVES_UP.test(answer)) return null;
  const links = answerLinks(answer);
  if (links.length !== 1) return null;
  const key = addressKey(links[0]);
  const been = [context.promptState?.url ?? '', ...(pagesSeen.get(context)?.keys() ?? []), ...(context.history?.history ?? []).map(step => step.state.url ?? '')];
  return !key || context.openedAddresses.has(key) || been.some(url => addressKey(url) === key) ? null : links[0];
}

const FEEDBACK = 'reviews?|ratings?|comments?';
const NO_FEEDBACK = new RegExp(`\\bno (?:[\\w-]+ ){0,3}(${FEEDBACK})\\b|\\bn(?:o|['’])t (?:currently |yet )?(?:display|show|have|offer|include|contain|list)(?: any)? (?:[\\w-]+ ){0,3}(${FEEDBACK})\\b`, 'i');

/**
 * The page's own count of what the answer says it has none of ("346 Reviews" against "does not display customer reviews").
 * Only reviews, ratings and comments: "no results" is often true of a filter on a page that also counts all results.
 */
export function countAgainstAnswer(context: AgentContext, answer: string): string | null {
  const said = NO_FEEDBACK.exec(answer);
  const page = said && pagesSeen.get(context)?.get(context.promptState?.url ?? '');
  if (!page) return null;
  const noun = (said[1] ?? said[2]).toLowerCase().replace(/s$/, '');
  return new RegExp(`(?<![\\d.,])[1-9][\\d,]*\\s+(?:customer |user |verified |global )?${noun}s?\\b`, 'i').exec(page)?.[0] ?? null;
}

/** "Slide 4 of 10", as sliders name their items for screen readers. */
const SLIDE = /\b(\d{1,3}) of (\d{1,3})\b/i;

/**
 * An answer that lists the items of a slider which has more than this page shows: `{ shown: 4, total: 10, next }`. Live, "the
 * onboard activities" were answered with the four in view, each labelled "Slide Number n of 10", the arrow beside them.
 */
export function partOfSlider(context: AgentContext, answer: string): { shown: number; total: number; next: string | null } | null {
  const said = answer.toLowerCase();
  const nodes = [...(context.promptState?.selectorMap ?? [])];
  const named = new Map<number, Set<number>>();
  for (const [, node] of nodes) {
    const label = node.attributes?.['aria-label'] ?? '';
    const [whole, at, of] = SLIDE.exec(label) ?? [];
    const name = whole ? label.slice(0, label.indexOf(whole)).split(/\s[-–|:]\s|,/)[0].trim().toLowerCase() : '';
    if (name.length > 3 && said.includes(name)) named.set(Number(of), (named.get(Number(of)) ?? new Set()).add(Number(at)));
  }
  for (const [total, items] of named) {
    if (items.size < 2 || items.size >= total) continue;
    const next = nodes.find(([, node]) => /\bnext\b/i.test(node.attributes?.['aria-label'] ?? '') && node.attributes.disabled !== 'true');
    return { shown: items.size, total, next: next ? `[${next[0]}] "${next[1].attributes['aria-label']}"` : null };
  }
  return null;
}

/** The chart, figure or map a task asks to see, as the words around it; null when it asks for none. */
export function asksVisual(task: string): string[] | null {
  if (!/\b(?:show|view|see|open|display|find|bring up|pull up)\b[^.]*\b(?:chart|graph|figure|plot|diagram|histogram|heat ?map|infographic)s?\b/i.test(task)) return null;
  return [...informationWords(task)].filter(word => word.length > 3);
}

/** An answer that says the task worked: solved, passed, compiles, accepted, done without error. */
const CLAIMS_WORKED = /\b(solved|passe[sd]|accepted|compiles|compiled|runs without (an )?error|no errors?|working|works|succeeded|successfully|is correct)\b/i;
/** A result a page shows when code, a build or a test did not work. Phrases a result panel prints, not the word "error" alone. */
const FAILURE_RESULT = /\b(compile error|compilation (error|failed)|runtime error|wrong answer|time limit exceeded|memory limit exceeded|output limit exceeded|syntax ?error|build failed|tests? failed|[0-9]+ (tests? )?failed|line \d+: error|error: [a-z][^\n]{0,60}expected|exception in thread|traceback \(most recent call last\))/i;

/**
 * The failure result the current page shows while the answer says the task worked, or null. Live: LeetCode showed
 * "Compile Error" under the editor and the agent reported the daily question solved four times.
 */
export function successContradictedByPage(context: AgentContext, answer: string): string | null {
  if (!CLAIMS_WORKED.test(answer) || ABSENCE.test(answer)) return null;
  const state = context.promptState;
  if (!state || state.unreadable) return null;
  return FAILURE_RESULT.exec(visibleText(state))?.[0] ?? null;
}


const MONEY = /(?:[$€£¥₹]|\b(?:usd|eur|gbp|inr)\s?)\s?(\d[\d,]*(?:\.\d+)?)/gi;
const money = (text: string): number[] => [...text.matchAll(MONEY)].map(match => Number(match[1].replace(/,/g, ''))).filter(Number.isFinite);

const PRICE_RANGE = /(?:between\s+)?(?:[$€£¥₹]|\b(?:usd|eur|gbp|inr)\s?)\s?(\d[\d,]*(?:\.\d+)?)\s*(?:and|to|-|–|—)\s*(?:[$€£¥₹]\s?)?(\d[\d,]*(?:\.\d+)?)/i;
const PRICE_BELOW = /\b(?:under|below|less than|up to|at most|no more than|max(?:imum)?(?: of)?)\s+(?:[$€£¥₹]|\b(?:usd|eur|gbp|inr)\s?)\s?(\d[\d,]*(?:\.\d+)?)/i;
const PRICE_ABOVE = /\b(?:over|above|more than|at least|from|min(?:imum)?(?: of)?)\s+(?:[$€£¥₹]|\b(?:usd|eur|gbp|inr)\s?)\s?(\d[\d,]*(?:\.\d+)?)/i;

/**
 * The price bounds a task states: "between $15 and $20", "$15-$20", "under $50", "at least $30". Null when it states
 * none; a bound that is missing is infinite.
 */
function priceBounds(task: string): { min: number; max: number } | null {
  const range = PRICE_RANGE.exec(task);
  if (range) {
    const [a, b] = [Number(range[1].replace(/,/g, '')), Number(range[2].replace(/,/g, ''))];
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const below = PRICE_BELOW.exec(task);
  if (below) return { min: -Infinity, max: Number(below[1].replace(/,/g, '')) };
  const above = PRICE_ABOVE.exec(task);
  if (above) return { min: Number(above[1].replace(/,/g, '')), max: Infinity };
  return null;
}

/** The answer without the task's own limits said back ("within your $15-$20 range"): they are not anything's price. */
function withoutLimits(answer: string, bounds: { min: number; max: number }): string {
  return [PRICE_RANGE, PRICE_BELOW, PRICE_ABOVE].reduce(
    (text, limit) =>
      text.replace(new RegExp(limit.source, 'gi'), phrase => {
        const amounts = (phrase.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(amount => Number(amount.replace(/,/g, '')));
        return amounts.every(amount => amount === bounds.min || amount === bounds.max) ? ' ' : phrase;
      }),
    answer,
  );
}

/**
 * Whether every price the answer names lies outside the price range the task states: an answer that picked a $9.99
 * wine for "$15 to $20" and added it to the cart (live Online-Mind2Web). An answer with no price, or with one price
 * inside the range, is left alone: other amounts (shipping, a total for several bottles) are not the item's.
 */
export function pricesOutsideTaskRange(task: string, answer: string): boolean {
  const bounds = priceBounds(task);
  if (!bounds) return false;
  const prices = money(withoutLimits(answer, bounds));
  if (prices.length === 0) return false;
  return prices.every(price => price < bounds.min || price > bounds.max);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DATE_IN_TEXT = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?\b(?:,? (\d{4}))?|\b(\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b(?:,? (\d{4}))?/gi;

/**
 * The period the task names ("this month") when the answer gives dates and not one of them is inside it: a live list of
 * events "for this month" held only the next month's. Null for an answer without dates or one that says there are none.
 * A month comes with its dates: told only "this month", a live run called January this month on December 25.
 * ponytail: English, and weeks are read generously (a site's week may start on either day).
 */
export function datesOutsideTaskPeriod(task: string, answer: string, now = new Date()): string | null {
  const named = /\b(this|next) (week(?:end)?|month)\b|\btomorrow\b/i.exec(task);
  if (!named || saysAbsent(answer)) return null;
  const next = named[1]?.toLowerCase() === 'next';
  const day = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
  const month = (offset: number, date: number) => new Date(now.getFullYear(), now.getMonth() + offset, date).getTime();
  const [from, to] = !named[1]
    ? [day(1), day(1)]
    : named[2].toLowerCase() === 'month'
      ? [month(next ? 1 : 0, 1), month(next ? 2 : 1, 0)]
      : next ? [day(1), day(14)] : [day(-6), day(7)];
  // A month is written with a capital; "you may 2" is not one.
  const dates = [...answer.matchAll(DATE_IN_TEXT)].filter(found => /^[A-Z]/.test(found[1] ?? found[5])).map(found => {
    const at = (year: number) => new Date(year, MONTHS.indexOf((found[1] ?? found[5]).slice(0, 3).toLowerCase()), Number(found[2] ?? found[4])).getTime();
    const year = found[3] ?? found[6];
    if (year) return at(Number(year));
    // No year written: the one that puts it nearest to today.
    return [-1, 0, 1].map(offset => at(now.getFullYear() + offset)).sort((a, b) => Math.abs(a - now.getTime()) - Math.abs(b - now.getTime()))[0];
  });
  if (dates.length === 0 || dates.some(date => date >= from && date <= to)) return null;
  const written = (at: number) => new Date(at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  return named[0].toLowerCase() + (named[2]?.toLowerCase() === 'month' ? ` (${written(from)} to ${written(to)})` : '');
}

/** A list's own count of what it holds: "303 results", "1,500+ homes". */
const LIST_COUNT = /\b(\d[\d,]*)\+? (?:results|items|products|listings|matches|jobs|homes|properties|courses|recipes|movies|videos|talks|books|articles)\b/gi;
/** Up to this many, a list can be read whole on a page or two. */
const READABLE_LIST = 50;
/** Up to this many are in view at once: a longer list with its own sort control is sorted rather than read. */
const LIST_IN_VIEW = 10;
/** An ordering a task asks for in its own words, "best" and "top" left out: they often order nothing. */
const TASK_EXTREME = /\b(?:cheapest|newest|latest|oldest|earliest|nearest|closest|largest|smallest|biggest|(?:lowest|highest)[ -]\w+|most (?:recent|viewed|popular|reviewed|expensive|helpful|useful)\w*)\b/i;

/**
 * An extreme ("most viewed") called applied over a long list that nothing sorted: only the items in view were compared.
 * Live, the "most viewed" talk was the highest of the first page of 303 unsorted results, twice, and wrong both times.
 * An extreme the plan never listed counts too: "lowest-priced" was left out of one, and the first of 23 copies by relevance
 * was given as the cheapest at $165 with one at $120 further down.
 */
export function unsortedExtreme(context: AgentContext, requirements: PlannerRequirement[], task = ''): { requirement: string; count: number } | null {
  const state = context.promptState;
  if (!state || state.unreadable || context.sortChosen) return null;
  const count = Math.max(0, ...[...visibleText(state).matchAll(LIST_COUNT)].map(found => Number(found[1].replace(/,/g, ''))));
  const unlisted = requirements.some(({ requirement }) => wantsExtreme(requirement)) || SORT_EVIDENCE.test(state.url) ? undefined : TASK_EXTREME.exec(task)?.[0];
  const item = unlisted
    ? { requirement: unlisted, status: 'applied' as const }
    : requirements.find(({ requirement, status, evidence }) =>
      status === 'applied' && wantsExtreme(requirement) && !SORT_EVIDENCE.test(evidence ?? '') && !URL_EVIDENCE.test(evidence ?? ''));
  if (!item || count <= (controlFor(context, item) ? LIST_IN_VIEW : READABLE_LIST)) return null;
  return sortPressed(context, item) ? null : { requirement: item.requirement, count };
}

/** The sliders on this page and how they are set, or '' without any: live, seven were read by script for 12 steps and never set. */
export function sliderHint(context: AgentContext): string {
  const sliders = [...(context.promptState?.selectorMap ?? [])]
    .filter(([, node]) => node.attributes?.role === 'slider' || node.attributes?.type === 'range')
    .map(([index]) => `[${index}]`);
  return sliders.length > 0 ? ` The sliders here (${sliders.slice(0, 10).join(', ')}) are set with input_text and the number wanted.` : '';
}

/** A page that refuses the browser, not one that has nothing to show. */
const BLOCKED_PAGE = /\b(403 forbidden|error 403|access denied|you (?:do ?n[o']?t|don't) have permission to (?:access|view)|request (?:was )?blocked|verify you are (?:a )?human|are you a robot|unusual traffic from your|enable javascript and cookies to continue|pardon our interruption)\b/i;
/** An answer that says so, in its own words. */
const SAYS_BLOCKED = /\b(block(?:ed|ing|s)?|forbidden|denied|403|captcha|robot|refus(?:ed|es)|not (?:allow|accessible)|inaccessible|unable to (?:access|reach|open)|could ?n[o']?t (?:access|reach|open))\b/i;

/** Whether the page the task ends on is a block page and the answer does not say the site blocked it. */
export function endsOnBlockedPage(context: AgentContext, answer: string): boolean {
  const state = context.promptState;
  if (!state || state.unreadable || SAYS_BLOCKED.test(answer)) return false;
  return BLOCKED_PAGE.test(visibleText(state));
}

/**
 * Whether the task ends on a page that refuses the browser (the strict short-page check) and the answer says so. Nothing
 * on that page can be looked at again, so a send-back asking to look is a wasted call (live Haiku run: FedEx's
 * access-denied page, three send-backs, 70 s). A verification challenge counts once the user was asked to pass it and it
 * is still there (live: a shop's "I am human" box, three send-backs about filters nobody could apply).
 */
export function reportsRefusal(context: AgentContext, answer: string): boolean {
  const state = context.promptState;
  if (!state || state.unreadable || !SAYS_BLOCKED.test(answer)) return false;
  return blockedPage(state) !== null || (challengeOnPage(state) !== null && askedToPassChallenge(context));
}

function askedToPassChallenge(context: AgentContext): boolean {
  return context.messageManager.getTranscript().some(
    entry =>
      entry.type === 'turn_ai' &&
      (entry.message as { tool_calls?: Array<{ name: string; args: Record<string, unknown> }> }).tool_calls?.some(
        call => call.name === 'ask_human' && isChallengeQuestion(String(call.args.question ?? '')),
      ),
  );
}

/** The name of a control that only opens a panel of choices: nothing is applied by pressing it. */
const PANEL_OPENER = /^\W*(?:show |open |all |more |advanced |hide )?(?:filters?(?: results)?|sort(?: by| results)?|refine(?: results| search)?|advanced(?: search| filters?)?|options|narrow(?: results| by)?)\W*$/i;

/**
 * Whether the last thing the agent did was open a filter, sort or refine panel: the task ends with the choices
 * inside it never made (live Online-Mind2Web: "Filter Results" opened, size 4 never ticked, task finished).
 */
export function endsOnOpenedPanel(context: AgentContext): boolean {
  const act = context.lastAct;
  return !!act && act.name === 'click_element' && PANEL_OPENER.test(act.label.replace(/\s+/g, ' ').trim());
}

/**
 * Whether the last thing the agent did was pick a value in a dropdown: the page has not been asked to use it yet (a
 * "50 miles" radius chosen, the Search button never pressed; live Online-Mind2Web, a vet search).
 */
export function endsOnUnsubmittedChoice(context: AgentContext): boolean {
  return context.lastAct?.name === 'select_dropdown_option';
}

/** The button of a filter panel that shows the filtered list: "See 24 homes", "Show results", "Apply filters". */
export const PANEL_APPLY =
  /^\W*(?:(?:see|show|view)\s+(?:all\s+)?[\d,.]+\+?\s+(?!(?:more|comments?|reviews?|photos?|images?|replies)\b)\w+|(?:see|show|view)\s+(?:results|matches|homes|listings|items|products)|apply(?:\s+(?:all\s+)?filters?)?)\W*$/i;

/** The button of a small dialog that keeps the value chosen in it: until it is pressed the page behind shows the old list. */
const CHOICE_SAVE = /^\W*(?:save|apply|confirm|update)\s+(?:my |your |this |the )?(?:location|zip(?: code)?|postcode|store|address|dates?|selections?|choices?|preferences)\W*$/i;

/**
 * The panel's own button still waiting after boxes were ticked, as `[67] "See 0 Homes"`, or null. Live, a home search
 * ended with every filter ticked and the panel open: the filtered list was never shown, and the answer was not from it.
 */
export function unpressedApply(context: AgentContext, state = context.promptState, act = context.lastAct): string | null {
  const nodes = [...(state?.selectorMap ?? [])].map(([index, node]) => ({
    index,
    ticks: /^(checkbox|radio)$/.test(node.attributes?.type ?? node.attributes?.role ?? ''),
    button: node.tagName?.toLowerCase() === 'button' || node.attributes?.role === 'button',
    shown: node.isInViewport === true && node.attributes?.disabled !== 'true',
    label: (node.attributes?.['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim(),
  }));
  const ticked = act?.name === 'fill_form' || (act?.name === 'click_element' && nodes.some(node => node.ticks && node.label === act.label));
  // Live, a place was picked in a dialog, "Save location" was left there, and all 67 jobs were reported as that town's.
  const apply = nodes.find(node => node.button && node.label !== act?.label && ((ticked && PANEL_APPLY.test(node.label)) || (node.shown && CHOICE_SAVE.test(node.label))));
  return apply ? `[${apply.index}] "${apply.label}"` : null;
}
