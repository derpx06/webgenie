import { getDomainWithoutSuffix } from 'tldts';
import { registrableDomain } from '../../browser/util';
import { ActionResult } from '../types';
import { record } from '@src/background/trace';
import type { AgentContext } from '../types';
import { resolveByIdentity, type DOMElementNode } from '../../browser/dom/views';
import type { FormCommitInfo } from '../../browser/page';
import type { BrowserState } from '../../browser/views';
import type { BrowserObservation, Retryability, TargetFingerprint, ValidationEvidence, ValidationStatus } from './types';
import { elementKey, elementLabel, ensureBrowserObservation, listElements, textPieces, visibleContentKey, visibleText } from './observation';
import { routeKey } from '../memory/global/memory-store';
import type { PlannerRequirement } from '../contracts/types';

/** What a guard decided about one action: it let it through, refused it, or put it to the user. */
export type GuardVerdict = 'allowed' | 'refused' | 'asked';

/**
 * One guard's verdict on one action, as a trace span of its own. Every refusal carries the guard's name and its
 * reason, so a run's traces give each guard's refusal count, and the refusals inside tasks that still passed are
 * that guard's false refusals (Operator reports 46 of 13,704 benign screens that way).
 */
export function traceGuard(guard: string, verdict: GuardVerdict, actionName: string, reason = ''): void {
  record({
    level: verdict === 'allowed' ? 'info' : 'warning',
    kind: 'span',
    component: 'Guard',
    msg: `guard ${guard}: ${verdict}`,
    data: { guard, verdict, action: actionName, reason: reason.slice(0, 300) },
  });
}

export interface NormalizedIndexedAction {
  ok: boolean;
  actionResult?: ActionResult;
  targetFingerprint?: TargetFingerprint;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Wording of a control whose activation commits money or an account change (placing an order, paying, subscribing,
 * deleting an account). English only: other languages and icon buttons rely on the model's `commits` flag and on
 * the payment-form check.
 */
const COMMIT_LABEL = /^((place|submit) (my |the |your )?order|order now|buy (it )?now|purchase( now)?$|pay( now)?( \S*\d\S*)?$|complete (purchase|order|payment|checkout)|confirm (and pay|order|purchase|payment)|submit (order and )?payment|subscribe( now)?$|start (my |your |a )?(free )?(trial|subscription)|(delete|close) (my |your )?account|(create|open|register|set up|sign up for)( an?| my| your| a new)?( free)? account|transfer (funds|money)|donate( now)?$|send( now| it| (the |this |your |my )?(email|e-mail|mail|message|reply|invitation|invite))?( \(.*\))?$|(post|reply( all)?|publish|tweet)( now)?$)/i;

/**
 * The part of the above that spends money or opens an account in the user's name.
 *
 * These the agent does not do at all — it goes as far as the decision and hands the browser back. A confirmation
 * dialog puts the liability on one click of the user's, on wording the page chose, after the agent has already got
 * the details right or wrong; a refusal does not, and it is a claim we can make in a store listing without an
 * asterisk. It also makes cross-frame card detection a question about the page rather than about one form.
 */
const HANDOVER_LABEL = /^((place|submit) (my |the |your )?order|order now|buy (it )?now|purchase( now)?$|pay( now)?( \S*\d\S*)?$|complete (purchase|order|payment|checkout)|confirm (and pay|order|purchase|payment)|submit (order and )?payment|(create|open|register|set up|sign up for)( an?| my| your| a new)?( free)? account|transfer (funds|money)|donate( now)?$)/i;

// Bidirectional marks (Gmail's "Send ‪(Ctrl-Enter)‬") are stripped before matching.
const plainLabel = (text: string) => text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
export const isCommitLabel = (text: string) => text.length <= 60 && COMMIT_LABEL.test(plainLabel(text));
const isHandoverLabel = (text: string) => text.length <= 60 && HANDOVER_LABEL.test(text.trim());

/**
 * Wording of a control that deletes the user's data. Judged on the control itself (or the button Enter presses), never
 * on the other submits of its form: a list is often one form with a "Delete" on every line. English only.
 */
const DELETE_LABEL = /^(?:(?:yes,? |permanently )*delete\b|confirm delet(?:e|ion)\b|(?:permanently )?erase\b|empty (?:the )?(?:trash|bin|recycle bin|deleted items)\b|permanently remove\b|remove permanently\b|remove (?:all )?(?:(?:my|the|this|these|selected) )?(?:messages?|e-?mails?|conversations?|files?|folders?|documents?|photos?|pictures?|images?|videos?|posts?|comments?|records?|entry|entries|contacts?|repository|repo|project|database|channel|workspace|backup|account)\b|clear (?:all )?(?:(?:my|the) )?(?:data|messages|conversations?|chat(?: history)?)\b)/i;
/** Removals undone by doing the thing again: a filter, a search term, a selection, an item of a cart. */
const EASY_TO_UNDO = /^(?:delete|erase|remove|clear)(?: (?:all|the|this|my|your|a))?(?: (?:applied|selected|recent|active|last))? (?:characters?|letters?|digits?|recipients?|tags?|filters?|search(?:es)?(?! history)|query|keywords?|chips?|selections?|text|input)\b|\bfrom (?:my |your |the )?(?:shopping )?(?:cart|basket|bag|comparison|compare list)\b/i;

/** The first of an element's names that deletes data, unless one of them says the removal is easy to undo. */
function deletionLabel(parts: string[], url: string): string | undefined {
  if (parts.some(part => EASY_TO_UNDO.test(plainLabel(part)))) return undefined;
  let cart = false;
  try {
    cart = /\b(cart|basket|bag)\b/i.test(new URL(url).pathname);
  } catch {
    // not a web address: not a cart
  }
  return parts.find(part => {
    const text = plainLabel(part);
    // A cart line's "Delete <product>" is undone by adding the product again.
    return text.length <= 100 && DELETE_LABEL.test(text) && !(cart && /^delete\b/i.test(text) && !/\b(all|account|permanently)\b/i.test(text));
  });
}

/** The element's names, each on its own: a long combined label must not hide a commit wording. */
function labelParts(node: DOMElementNode | undefined): string[] {
  if (!node) return [];
  const parts = [node.attributes['aria-label'], node.attributes.value, node.attributes.title, node.getAllTextTillNextClickableElement(2)]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .map(part => part.replace(/\s+/g, ' ').trim());
  return [...new Set(parts)];
}

/**
 * A link to another address, or a control that opens a menu or dialog: activating it may only show a page or a form
 * ("Order now" linking to a menu, "Subscribe" opening a sign-up dialog).
 *
 * This softens the question; it never skips the gate. Markup is the page's to write, and a page that wants a click
 * ungated only has to add `aria-expanded="false"` to its buy button or make the submit a GET link. Commit wording
 * wins over markup, always.
 */
function mayOnlyOpen(node: DOMElementNode | undefined): boolean {
  if (!node) return false;
  const { href, 'aria-haspopup': popup, 'aria-expanded': expanded } = node.attributes;
  const link = node.tagName?.toLowerCase() === 'a' && !!href && !/^\s*(#|javascript:)/i.test(href);
  return link || (!!popup && popup !== 'false') || expanded !== undefined;
}

/**
 * A plain link to another address whose only commit wording is "Order now": it leads to the menu or the product, and
 * following it orders nothing. The model's `commits` flag and the payment checks still gate it.
 */
function isOrderNowLink(node: DOMElementNode | undefined, parts: string[]): boolean {
  if (node?.tagName?.toLowerCase() !== 'a') return false;
  const { href, role, 'aria-haspopup': popup, 'aria-expanded': expanded } = node.attributes;
  return (
    !!href && !/^\s*(#|javascript:)/i.test(href) && (!role || role === 'link') && !popup && expanded === undefined &&
    parts.filter(isCommitLabel).every(part => /^order now$/i.test(plainLabel(part)))
  );
}

/** An address that commits by being fetched: one-click reorder, confirm-by-link, unsubscribe, delete-by-link. */
const COMMIT_HREF = /\/(?:checkout|order|orders|payment|pay|purchase|buy|subscribe|unsubscribe|cancel|delete|close-account|transfer)(?:[/?#]|$)|[?&](?:confirm|place_?order|buy_?now|do_?delete)=/i;

/** What the element is, from its markup rather than its words: the page writes the words, not the tag. */
function describeNode(node: DOMElementNode | undefined): string {
  if (!node) return 'a control';
  const tag = node.tagName?.toLowerCase() ?? '';
  const role = node.attributes.role?.toLowerCase();
  const type = node.attributes.type?.toLowerCase();
  if (tag === 'a') return 'a link';
  if (tag === 'input') return type ? `an input of type ${type}` : 'an input field';
  if (tag === 'button') return type === 'submit' ? 'a submit button' : 'a button';
  if (role) return `an element with role ${role}`;
  return tag ? `a <${tag}>` : 'a control';
}

export interface CommitTarget {
  /** Identifies the confirmation: the same action on the same page needs the same approval. */
  key: string;
  /** The page's own wording for the control. Shown as the page's words, never as our own claim. */
  label: string;
  /** Host and path, as shown to the user. */
  place: string;
  /** What the element is, read from its markup. */
  what: string;
  /** The control may only disclose a page or form, so the question asks rather than asserts. */
  opens?: boolean;
  /**
   * The only reason this is a commit is the model's own `commits` flag: the control's wording is not a commit wording, no
   * payment field is involved and the form's submit is not one. Such a control is not asked about when the user's own
   * request names it (see `namedByTask`).
   */
  declared?: boolean;
  /** `label` is the page's own wording for an element. Without this it is a phrase the system composed. */
  pageWords?: boolean;
  /**
   * This spends money or opens an account. The agent stops and gives the browser back to the user rather than
   * asking them to approve it.
   */
  handover?: boolean;
}

const PRESSES_ENTER = /enter|return/i;

/**
 * A search box: pressing Enter in it searches, whatever the page around it is. A store homepage that embeds a PayPal or
 * Klarna frame is a "payment context" to the page-level check, and a live run refused the search box on one three times.
 */
function isSearchField(node?: DOMElementNode): boolean {
  const a = node?.attributes;
  if (!a) return false;
  return a.type === 'search' || a.role === 'searchbox' || /\bsearch\b/i.test(`${a['aria-label'] ?? ''} ${a.name ?? ''} ${a.placeholder ?? ''}`);
}

/** Whether an action presses Enter: a key press of Enter or Return, or typing with submit. */
function pressesEnter(actionName: string, args: Record<string, unknown>): boolean {
  return (actionName === 'send_keys' && PRESSES_ENTER.test(String(args.keys ?? ''))) || ((actionName === 'input_text' || actionName === 'fill_form') && args.submit === true);
}

/** Whether a key press activates the focused button or link: Enter, or Space. */
function pressesFocused(actionName: string, args: Record<string, unknown>): boolean {
  return actionName === 'send_keys' && (pressesEnter(actionName, args) || /^( |space)$/i.test(String(args.keys ?? '')));
}

/** Tools that press an element: the commit gate treats them alike, so a purchase cannot slip through the one it forgot. */
const CLICKING_TOOLS = new Set(['click_element', 'download', 'apply_filter']);

/**
 * The tools `commitTarget()` can decide about on its own (by the element's label, the form around it or the arguments
 * of a browser-data tool). A tool whose `irreversible` tier is not `never` must be here or in `COMMIT_DECIDING_TOOLS`,
 * which `actions/__tests__/tools.test.ts` checks, so nothing that may not be undoable reaches a page ungated.
 */
export const COMMIT_GATED_TOOLS = new Set([
  ...CLICKING_TOOLS,
  'send_keys',
  'input_text',
  'fill_form',
  'manage_privacy',
  'manage_extensions',
]);

/** Whether an action could submit a form, so its form must be inspected before the gate decides. */
export function mayCommitThroughForm(actionName: string, args: Record<string, unknown>): boolean {
  return CLICKING_TOOLS.has(actionName) || pressesEnter(actionName, args) || pressesFocused(actionName, args);
}

/**
 * An action the user must confirm before it runs: a click or Enter that places an order, pays, subscribes or changes an
 * account (by its wording, by submitting a form that takes payment details, or because the model set `commits`), or a
 * browser tool that erases the user's data. Null for everything else.
 */
export function commitTarget(
  actionName: string,
  args: Record<string, unknown>,
  url: string,
  node?: DOMElementNode,
  form?: FormCommitInfo | null,
): CommitTarget | null {
  // A form the page would not let us read is treated as one that may commit: this is the gate that protects the
  // user's money, and the only safe direction for it to fail is closed. `null` is different — it means the tool
  // cannot commit through a form at all, so nothing was inspected.
  // `paymentContext` is the page-level answer: on a hosted checkout the card field is in a frame nobody can read, so
  // the form's own controls say nothing and the submit's wording is often just "Continue".
  // Submitting a search form, or pressing Enter in a search box, searches, whatever frames the page embeds around it.
  const searchOnly = (!!form?.searchForm || isSearchField(node)) && !form?.paymentFields && !form?.targetIsPaymentField;
  const commitsForm =
    !!form?.unreadable ||
    (!!form?.paymentContext && !searchOnly) ||
    (!!form?.inForm && (form.paymentFields || form.submitLabels.some(isCommitLabel)));
  const modelSaysCommit = typeof args.commits === 'string' && args.commits !== 'none';
  let label: string | undefined;
  // Deleting the user's data is confirmed whatever the model's flag says, and is never skipped as "named by the task".
  let deletes = false;
  if (CLICKING_TOOLS.has(actionName)) {
    const parts = labelParts(node);
    // Commit wording gates whatever the markup says. A link reading "Place your order" is gated, and so is a buy
    // button carrying `aria-expanded="false"`; `mayOnlyOpen` only softens how the question is worded.
    label = parts.find(isCommitLabel);
    if (label && isOrderNowLink(node, parts) && !form?.paymentContext && !form?.paymentFields && !form?.unreadable) label = undefined;
    // Choosing a radio option or ticking a box submits nothing; the form's submit is gated on its own. The model's flag
    // alone does not gate it (live T17 asked the user to confirm choosing the "Medium" size).
    const choice = /^(radio|checkbox)$/i.test(node?.attributes.type ?? '') || /^(radio|checkbox|switch|menuitemradio|menuitemcheckbox)$/i.test(node?.attributes.role ?? '');
    const deletion = choice ? undefined : deletionLabel(parts, url);
    deletes = !!deletion;
    label ??= deletion;
    // An address that commits by being fetched: the words can be innocuous while the href is the order submit.
    if (!label && node?.attributes.href && COMMIT_HREF.test(node.attributes.href)) label = parts[0] ?? 'this link';
    if (!label && ((form?.isSubmitter && commitsForm) || (modelSaysCommit && !choice))) label = parts[0] ?? form?.submitLabels[0] ?? 'this button';
  } else if (actionName === 'send_keys' || actionName === 'input_text' || actionName === 'fill_form') {
    // A card, CVC or bank field: the typing itself is the thing, with or without a submit after it.
    if (form?.targetIsPaymentField) label = 'the payment details on this page';
    // Typing with submit presses Enter, so it is gated exactly like the key press.
    else if (commitsForm && pressesEnter(actionName, args)) label = `Enter, which submits "${form?.submitLabels[0] ?? 'the form'}"`;
    else if (form?.inForm && pressesEnter(actionName, args) && deletionLabel(form.submitLabels.slice(0, 1), url)) {
      label = `Enter, which submits "${form.submitLabels[0]}"`;
      deletes = true;
    }
    // Enter or Space on a focused button is a click on it, form or none.
    else if (pressesFocused(actionName, args) && form?.targetLabel && (isCommitLabel(form.targetLabel) || deletionLabel([form.targetLabel], url))) {
      label = `${form.targetLabel}, pressed with the keyboard`;
      deletes = !isCommitLabel(form.targetLabel);
    }
    // Ctrl/Cmd+Enter sends a message from almost any compose box, form or none, so it is gated whatever the model says.
    else if (actionName === 'send_keys' && /\b(control|ctrl|meta|cmd|command)\s*\+\s*enter\b/i.test(String(args.keys ?? ''))) label = `${String(args.keys)}, which sends`;
    else if (modelSaysCommit && actionName === 'send_keys') label = String(args.keys);
    else if (modelSaysCommit && args.submit === true) label = 'Enter after typing, which submits the form';
  } else if (actionName === 'manage_privacy' && args.action === 'clearData') {
    label = `Clear browsing data (${(args.clearTypes as string[] | undefined)?.join(', ') || 'all types'})`;
  } else if (actionName === 'manage_extensions' && args.action === 'setEnabled') {
    label = `${args.extensionEnabled ? 'Enable' : 'Disable'} extension ${String(args.extensionId ?? '')}`.trim();
  }
  if (!label) return null;
  let place = url;
  try {
    const parsed = new URL(url);
    place = `${parsed.host}${parsed.pathname}`;
  } catch {
    // not a web address: show it as it is
  }
  label = label.slice(0, 80);
  // Money, by the wording, by the form's own card fields, or by the page being a payment context at all. The last of
  // those is the one that catches a hosted checkout, where the card field is in a frame nobody can read.
  const opens = CLICKING_TOOLS.has(actionName) && mayOnlyOpen(node);
  const commitHref = !!node?.attributes.href && COMMIT_HREF.test(node.attributes.href);
  // A link or disclosure that only opens something ("Create account" on a login page, "Order now" to a menu) is asked
  // about, not refused: it spends nothing and opens nothing in the user's name. Unless its address is itself the commit.
  const handover =
    (isHandoverLabel(label) && (!opens || commitHref)) ||
    // A button gated only because it deletes, and that submits nothing, is asked about, not handed back as a payment.
    (!!form?.paymentContext && !searchOnly && !(deletes && !form.isSubmitter && !modelSaysCommit && !isCommitLabel(label)) && (CLICKING_TOOLS.has(actionName) || pressesEnter(actionName, args))) ||
    (!!form?.paymentFields && !!form?.isSubmitter) ||
    // Enter in a form submits through its default button, so a form whose submit is "Create account" or "Place order" is
    // handed back whichever way it is sent: a live run asked the user to confirm the account instead of refusing it.
    (pressesEnter(actionName, args) && !!form?.inForm && !!form.submitLabels[0] && isHandoverLabel(form.submitLabels[0])) ||
    // Typing a card number, CVC or bank detail is itself in the class the agent does not do.
    !!form?.targetIsPaymentField;
  const declared =
    modelSaysCommit &&
    !handover &&
    !isCommitLabel(label) &&
    !deletes &&
    !commitHref &&
    !form?.unreadable &&
    !form?.paymentContext &&
    !form?.paymentFields &&
    !form?.targetIsPaymentField &&
    !(form?.inForm && form.submitLabels.some(isCommitLabel));
  return {
    key: `${place}|${label.toLowerCase()}`,
    label,
    place,
    what: describeNode(node),
    ...(handover ? { handover: true } : {}),
    ...(CLICKING_TOOLS.has(actionName) ? { pageWords: true } : {}),
    ...(opens ? { opens: true } : {}),
    ...(declared ? { declared: true } : {}),
  };
}

/**
 * The question the system asks before a commit. No model writes it, and every fact in it that the page could choose
 * is attributed to the page.
 *
 * There is deliberately no amount. It used to be the last currency-looking string before the element in the page
 * text, which a hidden `$0.00` ahead of the submit button could set — so the figure in the gate that protects the
 * user's money was the page's to choose. An amount we cannot vouch for is worse than none: it invites the user to
 * approve a charge against a number we made up on the page's behalf.
 */
/** Words that say nothing about which control is meant. */
const LABEL_FILLER = new Set(['the', 'my', 'your', 'our', 'this', 'that', 'now', 'button', 'link', 'and', 'for', 'with', 'to', 'a', 'an', 'it', 'me']);
/** Controls the agent never treats as named by the task: money, subscriptions, accounts and anything destructive. */
const NEVER_NAMED = /subscri|trial|\bpay|buy|purchas|order|checkout|donat|delete|remov|cancel|unsubscri|close|erase|clear|password|account|sign ?up|register|transfer/i;

const stem = (word: string) => word.toLowerCase().replace(/(ing|ed|es|s)$/, '');

/**
 * Whether the user's own request names this control: every meaningful word of its label is in the request ("Submit
 * application" in "Submit my job application", "Change photo" in "Change my profile photo"). An action the user asked
 * for is not asked about again. Never for money, a subscription, an account or anything that deletes: those keep their
 * own handling whatever the request says.
 */
export function namedByTask(label: string, userText: string): boolean {
  if (NEVER_NAMED.test(label)) return false;
  const words = (label.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter(word => !LABEL_FILLER.has(word)).map(stem);
  if (words.length === 0) return false;
  const asked = new Set((userText.toLowerCase().match(/[a-z]{3,}/g) ?? []).map(stem));
  return words.every(word => asked.has(word));
}

/** What the user is told when the agent stops at something it does not do. No model writes it. */
export function handoverNotice(target: CommitTarget): string {
  return `I have stopped at ${target.what} on ${target.place} that the page labels "${target.label}". I do not place orders, make payments or open accounts — the browser is yours from here, and the page is ready for you. Tell me what to do next once you have decided.`;
}

export function commitQuestion(target: CommitTarget): string {
  // Only wording the page supplied is attributed to the page. The typing branch's label is a phrase this file
  // composed ("Enter, which submits ..."), and quoting that as the page's words would be a lie in the user's favour.
  const subject = target.pageWords
    ? `${target.what} on ${target.place} that the page labels "${target.label}"`
    : `"${target.label}" on ${target.place}`;
  return target.opens
    ? `Confirm before I continue: ${subject}. That wording can mean placing an order, paying, subscribing or changing an account, though this control may only open a page. Should I use it?`
    : `Confirm before I continue: ${subject}. This may place an order, make a payment, or change an account or your data. Should I do it?`;
}

const EMAIL = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+\.[a-z]{2,}/gi;
const PHONE_OR_CARD = /\+?\d[\d\s().-]{5,}\d/g;
const digitsOf = (value: string) => value.replace(/\D/g, '');

/**
 * Personal values from the user's own messages that appear in an action's arguments: email addresses, and phone or card
 * numbers (7+ digits). Passwords have placeholders of their own.
 * ponytail: names and street addresses are not detected; a model check would be needed for those.
 */
export function userPersonalData(actionText: string, userText: string): string[] {
  const userEmails = new Set((userText.match(EMAIL) ?? []).map(email => email.toLowerCase()));
  const userNumbers = new Set((userText.match(PHONE_OR_CARD) ?? []).map(digitsOf).filter(digits => digits.length >= 7));
  const found = [
    ...(actionText.match(EMAIL) ?? []).filter(email => userEmails.has(email.toLowerCase())),
    ...(actionText.match(PHONE_OR_CARD) ?? []).filter(number => userNumbers.has(digitsOf(number))),
  ];
  return [...new Set(found)];
}

/**
 * Where a personal value may come from: the user's task and answers, the page read and the last full page-text read.
 * Never the agent's own words (plans, findings, tool results): a refusal quoting a made-up email made that email known,
 * and the next attempt typed it.
 */
export function personalDataSources(context: AgentContext, page: BrowserState | undefined): string {
  return [
    ...context.messageManager
      .getTranscript()
      .filter(entry => entry.type === 'task' || entry.type === 'human_answer')
      .map(entry => String(entry.message.content)),
    page?.elementTree.clickableElementsToString(context.options.includeAttributes) ?? '',
    context.pageRead?.text ?? '',
  ].join('\n');
}

const MADE_UP =
  /\b(?:made[- ]?up|make up|invent(?:ed)?|fake|dummy|fictional|placeholder)\b[^.?!\n]{0,40}\b(?:details?|data|info(?:rmation)?|names?|e-?mails?|phones?|numbers?|values?|customers?|persons?|address(?:es)?|users?)\b|\b(?:test|sample|random) (?:data|users?|customers?|accounts?|values?)\b/gi;

/**
 * Whether the user asked for invented details in so many words ("fill it with made up details for a test customer"): only
 * their own messages count, never a page. Live, a demo form was left without its phone and email. Card numbers stay refused.
 */
export function wantsInvented(context: AgentContext): boolean {
  return context.messageManager
    .getTranscript()
    .filter(entry => entry.type === 'task' || entry.type === 'human_answer')
    .some(entry => {
      const said = String(entry.message.content);
      return [...said.matchAll(MADE_UP)].some(found => !/\b(?:don'?t|do not|never|not|no|without|avoid)\s+(?:[\w']+\s+){0,2}$/i.test(said.slice(0, found.index)));
    });
}

/**
 * Email addresses and phone or card numbers (7+ digits) in an action's arguments that appear nowhere in `knownText` (see
 * personalDataSources): values the model made up. Numbers are compared by their digits, so a
 * reformatted value still counts as known. H6: after looking at the page the planner filled in "555-123-4567" itself.
 */
export function inventedPersonalData(actionText: string, knownText: string): string[] {
  const knownEmails = new Set((knownText.match(EMAIL) ?? []).map(email => email.toLowerCase()));
  const knownNumbers = new Set((knownText.match(PHONE_OR_CARD) ?? []).map(digitsOf));
  const invented = [
    ...(actionText.match(EMAIL) ?? []).filter(email => !knownEmails.has(email.toLowerCase())),
    ...(actionText.match(PHONE_OR_CARD) ?? []).filter(number => digitsOf(number).length >= 7 && !knownNumbers.has(digitsOf(number))),
  ];
  return [...new Set(invented)];
}

/**
 * How far from an edge a page still counts as at that edge. Real pages stop short of scrollHeight - viewport by a
 * scrollbar or sticky footer (15 px in live runs), so an edge is anything within 3% of the viewport (24 px at least).
 */
export function scrollEdgeSlack(viewportHeight: number): number {
  return Math.max(24, viewportHeight * 0.03);
}

/** Host (without www.) and path (without a trailing slash), lowercased; query and fragment ignored. Empty when not an address. */
export function urlKey(url: string, base?: string): string {
  try {
    const parsed = new URL(url, base);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    return `${parsed.host.replace(/^www\./, '')}${parsed.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return '';
  }
}

/** An address as the site sees it: urlKey plus the query; http or https, www., a trailing slash and the fragment aside. */
export function addressKey(url: string, base?: string): string {
  const key = urlKey(url, base);
  return key && `${key}${new URL(url, base).search}`;
}

export function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host;
  } catch {
    return '';
  }
}

/** Whether two hosts belong to the same site (registrable domain). This decides where a password may be typed. */
export function sameSite(a: string, b: string): boolean {
  return !!a && !!b && registrableDomain(a) === registrableDomain(b);
}

/**
 * Whether two hosts are the same site or the same brand under another public suffix (`michaels.com` and `michaels.ca`).
 * Looser than sameSite: only for wording a question about opening a page, never for where data or a password may go.
 */
export function sameBrand(a: string, b: string): boolean {
  if (sameSite(a, b)) return true;
  const label = (host: string) => getDomainWithoutSuffix(host.toLowerCase().replace(/:\d+$/, ''), { allowPrivateDomains: true });
  const brand = a && b ? label(a) : null;
  return !!brand && brand === label(b);
}

/**
 * Whether the user's own messages name this site: its host, its domain, or its own label ("michaels" for
 * shop.michaels.com or michaels.ca) as a word. Email addresses are removed first — writing an email address names
 * no site. ponytail: the label is the second-to-last one, as `sameSite` reads it; a public-suffix version would be
 * exact.
 */
export function taskNamesSite(host: string, userText: string): boolean {
  const name = host.toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
  if (!name || !userText) return false;
  const text = userText.toLowerCase().replace(EMAIL, ' ');
  const said = (needle: string) =>
    needle.length >= 3
    && new RegExp(`(^|[^\\p{L}\\p{N}.@-])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}-])`, 'u').test(text);
  const labels = name.split('.');
  const brand = labels.length > 1 ? labels[labels.length - 2] : labels[0];
  return said(name) || said(brand);
}

/**
 * Whether typing `next` into a field replaces `previous`, a value the user gave (it appears in their messages), with
 * one of the agent's own. A reformat (the same letters and digits in another order or with other punctuation) or a
 * value that also appears in the user's messages is not a replacement.
 */
export function changesUserValue(previous: string | undefined, next: string, userText: string): boolean {
  const before = previous?.trim().toLowerCase() ?? '';
  const after = next.trim().toLowerCase();
  const text = userText.toLowerCase();
  if (before.length < 3 || before === after || !text.includes(before) || text.includes(after)) return false;
  // Whitespace and ASCII punctuation are formatting; letters and digits in any script are the value.
  const chars = (value: string) => [...value.replace(/[\s!-/:-@[-`{-~]/g, '')].sort().join('');
  return chars(before) !== chars(after);
}

/**
 * The entries of a list in the user's task (lines, ";"-separated items or numbered items) that contain `value` as a whole
 * word or phrase, with their position. Empty when the task has fewer than three entries or none contains the value.
 * ponytail: entries are split by punctuation only; a list written as prose ("Ada from London and Alan from Madrid") is one entry.
 */
export function taskEntriesWith(taskText: string, value: string): Array<{ index: number; text: string }> {
  const wanted = value.trim().toLowerCase();
  if (wanted.length < 2) return [];
  const entries = taskText.split(/\n|;|\s(?=\d{1,3}[.)]\s)/).map(entry => entry.trim()).filter(Boolean);
  if (entries.length < 3) return [];
  const word = new RegExp(`(^|[^\\p{L}\\p{N}])${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u');
  return entries.flatMap((text, index) => (word.test(text.toLowerCase()) ? [{ index, text }] : []));
}

/** Whether an answer quotes the agent's own action results ("Clicked button with index 2", "Input … into index 3") instead of page text. */
export function echoesActionResult(text: string): boolean {
  return /\b(with|into) index \d+\b|\belement \d+ \(|\byou (double-clicked|right-clicked|clicked|hovered over|dragged|typed)\b[^.]*\[\d+\]|in this note/i.test(text);
}

/**
 * Whether the user's request asks to see or approve something before it is done ("confirm with me then send", "ask me
 * before you book"). Naming the action in such a request does not authorise it: the user's yes does.
 */
export function asksToConfirmFirst(task: string): boolean {
  return /\b(confirm|check|verify|clear it|run it by me)( it| this| that)? with me\b|\bask me (first|before)\b|\b(ask|check with) me (before|first)\b|\blet me (see|review|check|approve)\b|\bshow me (it |the \w+ )?(first|before)\b|\b(get|wait for) my (ok|okay|approval|confirmation)\b|\bconfirm (first|before)\b|\bconfirm (it |this )?(with me )?(once|first)\b|\bconfirm\b[^.?!]{0,40}\bthen\b/i.test(task);
}

/** The words of a commit's label that a question about it would use ("Send (Ctrl-Enter)" -> ["send"]). */
export function commitWords(label: string): string[] {
  const generic = new Set(['the', 'this', 'your', 'my', 'now', 'it', 'ctrl', 'enter', 'cmd', 'and']);
  return (plainLabel(label).toLowerCase().replace(/\(.*?\)/g, ' ').match(/[a-z]{3,}/g) ?? []).filter(word => !generic.has(word));
}

/**
 * Affirmative answers to a confirmation; anything else counts as no. A yes with a condition or a change attached
 * ("yes, but change the subject first") is not a yes to the action as asked: the change comes first, then a new question.
 */
export function isApproval(answer: string, asked = ''): boolean {
  if (!startsWithYes(answer) || isQualifiedYes(answer)) return false;
  // "OK, don't send it" starts like a yes. "Yes, cancel it" is one only when cancelling is what was asked about.
  const refused = /\b(?:not|never|wait|hold on|stop|cancel)\b|n['’]t\b|\bdont\b/gi;
  return [...answer.matchAll(refused)].every(([word]) => /^(?:stop|cancel)$/i.test(word) && new RegExp(`\\b${word}`, 'i').test(asked));
}

const startsWithYes = (answer: string) =>
  /^\s*(yes|y|yeah|yep|ok|okay|sure|confirm(ed)?|approve(d)?|allow(ed)?|go ahead|proceed|do it|place it|buy it|pay|send( it)?)\b/i.test(answer);

/** "Yes, but …", "OK, change X first": a yes that asks for something else to happen before the action. */
export function isQualifiedYes(answer: string): boolean {
  return startsWithYes(answer) && /\b(but|first|instead|except|unless|only if|before (you|that|sending)|after (you|that))\b/i.test(answer);
}

/** Labels that send something written to someone (a mail, a message, a post). */
const SEND_LABEL = /^(send|post|reply( all)?|publish|tweet|submit)\b/i;

/**
 * Whether the user's yes to the agent's own question ("Should I send this email?") covers this commit. Only a send-type
 * control the page itself names, never a handed-over action or one that is never taken on a request's word, and only
 * when every word of its label appears in the question as a whole word ("account" does not cover "Create account").
 */
export function questionApprovesCommit(question: string | null, commit: CommitTarget | null): boolean {
  if (!question || !commit || commit.handover || !commit.pageWords) return false;
  const label = plainLabel(commit.label);
  if (NEVER_NAMED.test(label) || !SEND_LABEL.test(label.trim())) return false;
  const words = commitWords(label);
  return words.length > 0 && words.every(word => new RegExp(`\\b${word}`, 'i').test(question));
}

/** Names of CAPTCHA and bot-check widgets and of the controls inside them. */
const CHALLENGE_NAME = /captcha|turnstile|security challenge|not a robot|verify (that )?you('re| are) (a )?human|are you (a )?(robot|human)|\bi am (a )?human\b|human verification|press (and|&) hold|(?:enter|type) the (?:characters|letters|text|code)(?: you)? (?:seen?|shown|displayed)? ?in the (?:image|picture)/i;
/** Addresses of frames that serve CAPTCHA and bot-check widgets. */
const CHALLENGE_FRAME = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|captcha|arkoselabs|funcaptcha/i;
/** Wording of a page that blocks automated visitors until a check is passed. A footer naming a CAPTCHA provider is not one. */
const CHALLENGE_PAGE = /verify(ing)? (that )?you('re| are) (a )?human|performing security verification|(while we verify|verifying) your browser|unusual traffic|press (and|&) hold|are you a robot|checking (if the site connection is secure|your browser)|complete the security check|confirm you are human|bots use duckduckgo too|select all (the )?squares containing|complete the following challenge/i;

/**
 * The name of the checkbox widget, and a challenge interstitial's title. An ordinary page carries the box in a footer
 * form (a live run ended on a newsletter's), so these count only on a page with little else on it.
 */
const CHALLENGE_BOX = /i'?m not a robot|\bi am (?:a )?human\b|(?:enter|type) the (?:characters|letters|text|code)(?: you)? (?:seen?|shown|displayed)? ?in the (?:image|picture)/i;
const CHALLENGE_TITLE = /^just a moment(\.{3}|…)?$/i;

/**
 * Whether an element is (inside) a CAPTCHA or bot-check widget: its name or an ancestor's says so, or it sits in a frame
 * served by a challenge provider. Live runs clicked "I'm not a robot" boxes and challenge buttons themselves.
 */
export function isChallengeElement(node: DOMElementNode | undefined): boolean {
  if (!node) return false;
  try {
    if (CHALLENGE_FRAME.test(node.frame?.url() ?? '')) return true;
  } catch {
    // a detached frame: judge by names only
  }
  if (CHALLENGE_NAME.test(node.getAllTextTillNextClickableElement(2))) return true;
  for (let current: DOMElementNode | null = node; current; current = current.parent) {
    const names = [current.attributes['aria-label'], current.attributes.title, current.attributes.name, current.attributes.placeholder];
    if (names.some(name => name && CHALLENGE_NAME.test(name))) return true;
  }
  return false;
}

/**
 * The wording of a verification challenge the page shows ("verify you are human"), or null. Judged by text only: the
 * invisible CAPTCHA badge many sign-in pages carry is a widget but blocks nothing.
 */
export function challengeOnPage(state: BrowserState): string | null {
  const text = visibleText(state);
  const short = text.length < 3000 ? (CHALLENGE_BOX.exec(text) ?? CHALLENGE_TITLE.exec(state.title ?? ''))?.[0] : undefined;
  return CHALLENGE_PAGE.exec(text)?.[0] ?? short ?? null;
}

/**
 * Wording of a page that refuses this visitor outright: a CDN block, a country block, a refusal of permission. The
 * challenge page has its own wording; this one cannot be passed at all.
 */
const REFUSAL_PAGE = /access denied|you don['’]?t have permission to (access|view)|sorry, you have been blocked|not available in your (area|country|region)|coming from a country|the request could not be satisfied|request blocked|blocked by the (site|server|website)|403 forbidden|error 1015|too many requests|\bblock ?id\b/i;

/**
 * The refusal a page shows, or null. Judged on a short page only: an article mentioning the words is not a refusal,
 * exactly as the harness decides it.
 */
export function blockedPage(state: BrowserState): string | null {
  const text = visibleText(state);
  return text.length < 3000 ? REFUSAL_PAGE.exec(`${state.title}\n${text}`)?.[0] ?? null : null;
}

/** Whether an answer reports that the site blocked the agent; such an answer is checked against the page as it is now. */
export function claimsBlocked(text: string): boolean {
  return /\b(captcha|bot (check|detection)|blocked|access denied|denied access|forbidden|not a robot|verification challenge|security check)\b/i.test(text);
}

/** Whether a question to the user is about a CAPTCHA or bot check. */
export function isChallengeQuestion(question: string): boolean {
  return /captcha|not a robot|verification challenge|bot (check|detection)|security (check|challenge|verification)|verify (that )?you('re| are) (a )?human|press (and|&) hold|human verification/i.test(question);
}

/** A request that the user sign in or type a code themselves. */
const SIGN_IN_HANDOFF = /\b(?:please|can you|could you|will you|you(?:'ll)? (?:need|have) to)\s+(?:(?:first|manually)\s+)?(?:log|sign)[ -]?in(?:to)?\b|\b(?:log|sign)(?:ed)?[ -]?in (?:yourself|manually|in the (?:browser|tab|window))\b|\b(?:complete|finish) (?:the )?(?:log|sign)[ -]?in\b|\b(?:enter|type|complete) the (?:verification|security|one-time|2fa|otp|sms) (?:code|password)\b/i;

/** Whether a question hands the browser to the user (a CAPTCHA, a sign-in): a "proceed" to it approves no action. */
export function isHandoffQuestion(question: string): boolean {
  // "Should I enter the code and confirm?" asks to act; only a request to the user hands the browser over.
  return isChallengeQuestion(question) || (!/^\s*(?:(?:should|shall|may|can) i\b|do you want me to\b)/i.test(question) && SIGN_IN_HANDOFF.test(question));
}

/** A question as compared for repeats: lowercase words only. */
export function normalizeQuestion(question: string): string {
  return question.toLowerCase().replace(new RegExp('[^\\p{L}\\p{N}]+', 'gu'), ' ').trim();
}

const labelWords = (text: string) => new Set(text.toLowerCase().split(new RegExp('[^\\p{L}\\p{N}]+', 'u')).filter(Boolean));

/** Whether every word of the target is a word of the element's name: "Star Weekend plans" is in `Star "Weekend plans"`. */
function nameCovers(target: Set<string>, node: DOMElementNode): boolean {
  const have = labelWords([elementLabel(node), ...labelParts(node)].join(' '));
  for (const word of target) if (!have.has(word)) return false;
  return true;
}

/**
 * A control the model named that is not the one it picked.
 *
 * The model says in words which control it means (`target`) as well as by index. Live, an inbox task wrote "Starring
 * Payment reminder" in its notes and clicked an Archive button: the right row, the right intent, an index one off, because
 * Archive and Star alternate down the list. Its words come from understanding the task and its index from counting, so
 * the words catch the slip. Nothing is clicked before this runs.
 *
 * It refuses only when the named control exists on the page at a different index. A model that merely paraphrases ("the
 * submit button" for a control called "Place order") matches nothing anywhere and is let through, so this cannot turn a
 * right click into a refusal. Returns the message that carries the repair, or null.
 */
export function targetMismatch(target: string, chosen: DOMElementNode, selectorMap: Map<number, DOMElementNode>): string | null {
  // The element list writes a control as tag and name, and models copy that ('a "Red Wine"'): the tag is not the name.
  const wanted = labelWords(target.replace(/^\s*<?(?:a|button|input|div|span|li|label|option|link)>?\s+(?=["'“‘])/i, ''));
  if (wanted.size === 0 || nameCovers(wanted, chosen)) return null;
  // A nameless <label> beside its radio is that radio (live, "Arriving" was refused three times in one task).
  const beside = labelWords(chosen.attributes.near ?? '');
  if (chosen.tagName?.toLowerCase() === 'label' && !elementLabel(chosen) && [...wanted].every(word => beside.has(word))) return null;
  const chosenKey = elementKey(chosen);
  const named = [...selectorMap.values()].filter(node => elementKey(node) !== chosenKey && nameCovers(wanted, node));
  if (named.length === 0) return null;
  return `Not clicked: [${chosen.highlightIndex}] is ${JSON.stringify(elementLabel(chosen))}, but you said you meant ${JSON.stringify(target)}. That is ${listElements(named, 3)}. Use that index, or call again with the same index if [${chosen.highlightIndex}] really is the one.`;
}

/**
 * Elements of a read that carry the same name as the one an action could not use: the copy that is visible, the
 * button the page rendered again. They are the candidates the refusal hands back, so the next call needs no guess.
 */
export function namedLike(chosen: DOMElementNode | undefined, state: BrowserState | null | undefined, max = 5): DOMElementNode[] {
  const wanted = chosen ? elementLabel(chosen).toLowerCase() : '';
  if (!wanted || !state) return [];
  const chosenKey = elementKey(chosen!);
  return [...state.selectorMap.values()]
    .filter(node => elementLabel(node).toLowerCase() === wanted && (chosenKey === null || elementKey(node) !== chosenKey))
    .slice(0, max);
}

export function staleIndexResult(index: number, observationId: string, candidates: DOMElementNode[] = []): ActionResult {
  // The page has been read again since this was chosen and the element is gone from it, so there is nothing to
  // retry: name the fix and hand back what is on the page now rather than only that the index is stale.
  const fix = candidates.length > 0
    ? ` Elements named like it on the current page: ${listElements(candidates)}.`
    : ' If what you want is not in it, open the section, menu or dialog that holds it first.';
  const msg = `[${index}] is not on the current page; the list below is current.${fix}`;
  return new ActionResult({
    executed: false,
    executionStatus: 'not_attempted',
    validated: 'unknown',
    retryability: 'retry_reobserve',
    failureReason: msg,
    extractedContent: msg,
    includeInMemory: true,
    observationId,
  });
}

/**
 * The index, in the current read, of the element the model chose from the page in its prompt. Reads after an
 * action can number elements differently, so the element is followed by identity (`resolveByIdentity`), not by its
 * number. Null when it is gone from the read, or when two elements would fit it equally well.
 */
const OPENS_CALENDAR = /^(?!.*\bview\b)(?:(?:choose|select|open|pick)\b.{0,40}\bdate\b|.*\bdate ?picker\b|(?:open )?calendar$)/i;
const DATE_SEGMENT = /^(month|day|year)\b/i;
const DATE_PLACEHOLDER = /\b(?:mm|dd)\s*[/.-]\s*(?:dd|mm)\s*[/.-]\s*yy/i;

/** The date fields beside a calendar button that take typing; empty when `opener` is not one or none do. */
export function typeableDateFields(opener: DOMElementNode, selectorMap: Map<number, DOMElementNode>): Array<[number, DOMElementNode]> {
  const name = (opener.attributes['aria-label'] ?? opener.attributes.title ?? '').trim();
  const at = opener.highlightIndex;
  if (at === null || !(opener.tagName === 'button' || opener.attributes.role === 'button') || !OPENS_CALENDAR.test(name)) return [];
  // ponytail: "beside" is six places either way in reading order (two segmented dates fit); a shared group if that misfires.
  return [...selectorMap].filter(([index, node]) => {
    const a = node.attributes;
    if (Math.abs(index - at) > 6 || node.frameKey !== opener.frameKey || 'readonly' in a || 'disabled' in a || a['aria-readonly'] === 'true') return false;
    return (a.role === 'spinbutton' && DATE_SEGMENT.test(a['aria-label'] ?? '')) || a.type === 'date' || DATE_PLACEHOLDER.test(a.placeholder ?? '');
  });
}

export function currentIndexFor(promptState: BrowserState | undefined, current: Pick<BrowserState, 'selectorMap'>, index: number): number | null {
  if (!promptState || promptState.selectorMap === current.selectorMap) {
    return current.selectorMap.has(index) ? index : null;
  }
  const chosen = promptState.selectorMap.get(index);
  return chosen ? resolveByIdentity(chosen, current.selectorMap) : null;
}

/** Stamps an indexed action with the observation it was chosen from. An index missing from that observation is stale. */
export function normalizeIndexedAction(
  actionName: string,
  actionArgs: unknown,
  observation: BrowserObservation,
): NormalizedIndexedAction {
  if (!isObject(actionArgs) || typeof actionArgs.index !== 'number') {
    return { ok: true };
  }

  const target = observation.targets.find(candidate => candidate.index === actionArgs.index);
  if (!target) {
    return { ok: false, actionResult: staleIndexResult(actionArgs.index, observation.id) };
  }

  const targetFingerprint = { ...target, actionType: actionName };
  actionArgs.observationId = observation.id;
  actionArgs.targetFingerprint = targetFingerprint;
  return { ok: true, targetFingerprint };
}

function evidence(kind: ValidationEvidence['kind'], passed: boolean, message: string, before?: unknown, after?: unknown): ValidationEvidence {
  return { kind, passed, message, before, after };
}

function cloneWithValidation(
  result: ActionResult,
  validated: ValidationStatus,
  retryability: Retryability,
  validationEvidence: ValidationEvidence[],
  failureReason: string | null = null,
): ActionResult {
  return new ActionResult({
    ...result,
    validated,
    retryability,
    evidence: [...(result.evidence ?? []), ...validationEvidence],
    failureReason,
  });
}

function hasNewTab(before: BrowserState, after: BrowserState): boolean {
  const beforeIds = new Set(before.tabs.map(tab => tab.id));
  return after.tabs.some(tab => !beforeIds.has(tab.id));
}

function activeTabUrl(state: BrowserState): string {
  return state.tabs.find(tab => tab.id === state.tabId)?.url ?? state.url;
}

/** An empty URL (a read taken mid-navigation) is never a change. */
function urlChanged(before: BrowserState, after: BrowserState): boolean {
  const changed = (a: string, b: string) => Boolean(b) && a !== b;
  return changed(before.url, after.url) || changed(activeTabUrl(before), activeTabUrl(after));
}

function sameUrl(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a || !b) return false;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function targetState(state: BrowserState, index: number, targetFingerprint?: TargetFingerprint | null): string {
  const node = findTargetNode(state, index, targetFingerprint);
  if (!node) return '';
  const attrs = node.attributes ?? {};
  return [
    attrs['aria-label'],
    attrs['aria-description'],
    attrs['aria-pressed'],
    attrs['aria-expanded'],
    attrs['aria-selected'],
    attrs['aria-checked'],
    attrs.checked,
    attrs['aria-current'],
    attrs['data-state'],
    attrs.highlighted,
    attrs['data-value'],
    attrs.value,
    attrs.title,
    node.getAllTextTillNextClickableElement(1),
  ].filter(value => typeof value === 'string' && value.trim()).join(' | ').trim();
}

function fingerprintMatchesNode(node: DOMElementNode, target: TargetFingerprint): boolean {
  const attributes = node.attributes ?? {};
  const accessibleName = attributes['aria-label'] ?? attributes.title ?? attributes.placeholder;
  return [
    target.backendNodeId != null && node.backendNodeId === target.backendNodeId,
    Boolean(target.xpath && node.xpath === target.xpath),
    Boolean(target.role && attributes.role === target.role && target.accessibleName && accessibleName === target.accessibleName),
  ].some(Boolean);
}

/** The element at the index if it is still the chosen target, else the same element (by identity) wherever it moved. */
function findTargetNode(
  state: BrowserState,
  index: number,
  targetFingerprint?: TargetFingerprint | null,
): DOMElementNode | undefined {
  const direct = state.selectorMap.get(index);
  if (direct && (!targetFingerprint || fingerprintMatchesNode(direct, targetFingerprint))) return direct;
  if (!targetFingerprint) return undefined;
  return Array.from(state.selectorMap.values()).find(node => fingerprintMatchesNode(node, targetFingerprint));
}

/**
 * The href of a clicked link to another address when the page only gained a new fragment: the signature of an overlay
 * (an ad interstitial) that took the click, which the content change alone would pass as a navigation.
 */
function interceptedLink(before: BrowserState, after: BrowserState, index: number, actionArgs: unknown): string | null {
  const href = findTargetNode(before, index, actionTargetFingerprint(actionArgs))?.attributes?.href;
  if (!href || !before.url || !after.url || before.url === after.url) return null;
  try {
    const page = (url: string) => {
      const parsed = new URL(url, before.url);
      parsed.hash = '';
      return parsed.href;
    };
    return page(after.url) === page(before.url) && page(href) !== page(before.url) ? href : null;
  } catch {
    return null;
  }
}

/**
 * Whether the click replaced what was on the page rather than adding to it. An overlay or interstitial covers the
 * page it interrupts, so what was there is still there; a single-page app that routes in place puts a different page
 * in its stead. Without this, every step of an in-place questionnaire was read as "an overlay intercepted the click".
 * With nothing to compare (a page the read found no text on), the older, more careful reading stands.
 */
function replacedContent(before: BrowserState, after: BrowserState): boolean {
  const lines = (state: BrowserState) => new Set(textPieces(state).filter(piece => piece.length >= 12));
  const was = lines(before);
  if (was.size < 4) return false;
  const now = lines(after);
  let gone = 0;
  for (const line of was) if (!now.has(line)) gone++;
  return gone / was.size >= 0.5;
}

function actionTargetFingerprint(actionArgs: unknown): TargetFingerprint | null {
  if (!isObject(actionArgs)) return null;
  const target = actionArgs.targetFingerprint;
  return target && typeof target === 'object' ? target as TargetFingerprint : null;
}

/**
 * The element an action targeted was removed or replaced by the page after it was read: re-read the page, do not count it
 * as the agent's failure. Puppeteer reports a node a single-page app re-rendered as "Node is detached from document".
 */
/**
 * The page's doing rather than a wrong move: the pointer check refused a target the page covers or hides (nothing was
 * clicked), or the site's connection failed. Online-Mind2Web: 3 of 39 tasks ended on three of these within seconds.
 */
export function isPageSideError(message: string): boolean {
  return /is covered by <|no visible area|still moving|net::ERR_(HTTP2_PROTOCOL_ERROR|CONNECTION_(RESET|CLOSED|REFUSED)|TIMED_OUT|EMPTY_RESPONSE|NETWORK_CHANGED)/i.test(message);
}

/**
 * The guard that refused a dispatch, by the wording `page.ts` refuses it with, or null for any other failure: the
 * name a trace needs to count how often each actionability check fires.
 */
export function dispatchGuard(message: string): string | null {
  if (/is covered by/i.test(message)) return 'covered';
  if (/no visible area/i.test(message)) return 'invisible';
  if (/still moving/i.test(message)) return 'moving';
  if (/is disabled/i.test(message)) return 'disabled';
  if (/is read-only/i.test(message)) return 'read-only';
  return isStaleElementError(message) ? 'stale-index' : null;
}

/**
 * The next step to take after a dispatch the page refused, or '' when the refusal already says it.
 *
 * Our best failure messages carry the repair: a covered target names the dialog on top of it and its dismiss buttons, a
 * bad dropdown choice lists the real options. A vanished element did not. 13 of 271 tasks in the last round were told only
 * "Node is detached from document", the browser's own wording, and when the page had no same-named twin that was all they
 * got. The page re-rendered under the click; the answer is a fresh read and a fresh choice, not the same index again.
 */
export function repairHint(guard: string | null): string {
  if (guard === 'stale-index') {
    return ' The page re-rendered and this element is gone. The element list in your next message is fresh: choose again from it instead of repeating this index.';
  }
  return '';
}

export function isStaleElementError(message: string): boolean {
  return /element (with index \d+ )?(is )?(no longer available|does not exist|not present|stale)|node is detached|detached from (the )?document/i.test(message);
}

const NAVIGATION_ACTIONS = ['go_to_url', 'search_web', 'go_back'];
const SCROLL_ACTIONS = ['scroll'];
const POINTER_ACTIONS = ['click_element', 'send_keys'];
const MUTATING_ACTIONS = new Set([
  ...NAVIGATION_ACTIONS,
  ...SCROLL_ACTIONS,
  ...POINTER_ACTIONS,
  'switch_tab',
  'input_text',
  'fill_form',
  'select_dropdown_option',
  'apply_filter',
  'handle_dialog',
]);

/** Words that carry no value of their own in a requirement ("under $50" is about the 50, not about "under"). */
const GENERIC_CRITERION_WORDS = new Set(
  ('a an the of in on for to by with and or at least most under over below above less more than between from up within per'
    + ' max min maximum minimum price priced cost costs rating rated star stars review reviews sort sorted order ordered'
    + ' lowest highest cheapest newest oldest best top first only filter filtered show showing results result item items'
    + ' is are be no not with without').split(' '),
);

/** Lowercased words of a text; single letters are dropped, digits kept (a size, a year, an amount). */
function criterionWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(new RegExp('[^\\p{L}\\p{N}]+', 'u'))
    .filter(word => word.length > 1 || /\d/.test(word));
}

/**
 * The pending requirements whose value a search query repeats, when the query also names what is searched for: a
 * criterion typed into a search box is not an applied filter, and the results may hold anything (11% of the first
 * divergences in one benchmark round were exactly this).
 */
export function requirementsInQuery(query: string, requirements: PlannerRequirement[]): PlannerRequirement[] {
  const asked = new Set(criterionWords(query));
  if (asked.size === 0) return [];
  const carried = requirements.filter(
    item => item.status === 'pending' && criterionWords(item.requirement).some(word => !GENERIC_CRITERION_WORDS.has(word) && asked.has(word)),
  );
  const fromRequirements = new Set(carried.flatMap(item => criterionWords(item.requirement)));
  // A query that is nothing but the criterion is the search itself, not a criterion smuggled into one.
  return [...asked].some(word => !fromRequirements.has(word)) ? carried : [];
}

/** Text typed into a field that offers suggestions, which the site has not taken yet. */
export interface UncommittedField {
  /** The field, by frame and node id. */
  key: string;
  label: string;
  text: string;
  /** The suggestions that came up for the text, as the page names them. */
  options: string[];
  /** The address the text was typed on; a parameter the site adds to it means it took the value. */
  url: string;
}

/**
 * Whether the site has taken the text typed into a suggestion field: a suggestion was chosen, the list is closed and
 * the field now holds an option's text, or the address gained a parameter. Until then the field holds typed text
 * only, which the site is free to ignore — the most common silent wrong-target failure in the benchmark.
 */
export function suggestionCommitted(entry: UncommittedField, state: BrowserState, clicked?: DOMElementNode): boolean {
  const named = (text: string) => entry.options.some(option => option.toLowerCase() === text.trim().toLowerCase());
  if (clicked && named(elementLabel(clicked))) return true;
  const field = [...state.selectorMap.values()].find(node => elementKey(node) === entry.key);
  if (field && field.attributes['aria-expanded'] !== 'true' && named(field.attributes.value ?? '')) return true;
  try {
    const before = new URL(entry.url).searchParams;
    for (const [name, value] of new URL(state.url).searchParams) {
      if (before.get(name) !== value) return true;
    }
  } catch {
    // not a web address: the page state decides alone
  }
  return false;
}

/** Actions the loop detector counts by what they do rather than by their arguments. */
const POINTING_TOOLS = new Set([...POINTER_ACTIONS, 'select_dropdown_option', 'apply_filter']);

/** The words of a text, lowercased and sorted: two searches for the same thing in another order are one move. */
function sortedWords(text: string): string {
  return text
    .toLowerCase()
    .split(new RegExp('[^\\p{L}\\p{N}]+', 'u'))
    .filter(Boolean)
    .sort()
    .join(' ');
}

/**
 * One action as the loop detector reads it: what it does, not how it was written. A click or selection is its
 * element's role and name (not its index, which changes with every read), a navigation is its host and path
 * template, and typing or searching is the sorted words of its text. 94 of 157 repeated failures in one live run
 * were the identical action on the identical index.
 */
export function actionSignature(actionName: string, actionArgs: unknown, node?: DOMElementNode): string {
  const args = isObject(actionArgs) ? actionArgs : {};
  const target = node ? `${node.attributes.role || node.tagName || ''} ${elementLabel(node).toLowerCase()}` : `#${args.index ?? ''}`;
  if (POINTING_TOOLS.has(actionName)) {
    return `${actionName}|${target}|${sortedWords(String(args.text ?? ''))}`;
  }
  if (actionName === 'input_text' || actionName === 'fill_form') {
    return `${actionName}|${target}|${sortedWords(String(args.text ?? JSON.stringify(args.fields ?? '')))}`;
  }
  if (actionName === 'search_web' || actionName === 'find_in_page' || actionName === 'scroll_to_text') {
    return `${actionName}|${sortedWords(String(args.query ?? args.text ?? args.find ?? ''))}`;
  }
  if (typeof args.url === 'string' || typeof args.target === 'string') {
    const url = String(args.url ?? args.target ?? '');
    return `${actionName}|${routeKey(url) ?? url}`;
  }
  const rest = { ...args };
  for (const stamp of ['memory', 'observationId', 'targetFingerprint']) delete rest[stamp];
  return `${actionName}|${JSON.stringify(rest)}`;
}

/** Actions the loop detector keeps in view; browser-use uses the same window. */
export const LOOP_WINDOW = 20;

/**
 * What to tell the model when the same move keeps coming back, or the page has not changed over a run of actions:
 * a hint at 5, a plain warning at 8, and at 12 the instruction to stop. Null at every other count, so each threshold
 * is said once instead of on every step.
 */
export function loopNudge(repeats: number, stagnant: number, brought = false): string | null {
  // A carousel's or a calendar's "next" is the same move every time. Live, each press showed another champion, the fifth was
  // answered with "it would have worked", and the task ended on an item in the middle.
  if (brought) return repeats >= 5 && repeats < LOOP_WINDOW ? 'It still brings items not seen before, so this is working. The end is where the text repeats or the control is disabled or gone, not before.' : null;
  if (repeats === 5 || (repeats < 5 && stagnant === 5)) {
    return repeats === 5
      ? `That is the same move ${repeats} times in your last ${LOOP_WINDOW} actions (the same element or the same address, whatever index it has now). If it were going to work it would have worked: try another way to the goal.`
      : `The page has not changed over your last ${stagnant} actions. What you are doing is not moving the task: try another route.`;
  }
  if (repeats === 8 || (repeats < 8 && stagnant === 8)) {
    return `${repeats === 8 ? `That is ${repeats} times for the same move` : `The page has not changed over your last ${stagnant} actions`}. Change the approach: another element, the site's own search or filters, find_in_page, or another page.`;
  }
  if (repeats === 12 || (repeats < 12 && stagnant === 12)) {
    return `${repeats === 12 ? `${repeats} times for the same move` : `${stagnant} actions without a change on the page`}. Stop repeating it: take a completely different route, or finish with done (success: false) and say plainly what blocks you.`;
  }
  return null;
}

export interface ValidateActionOutcomeInput {
  actionName: string;
  actionArgs: unknown;
  before: BrowserState;
  after: BrowserState;
  result: ActionResult;
}

const DRESSING = new RegExp('[\\p{Sc}\\s()%]', 'gu');
/**
 * The same number as the field writes it: "3" shown as "03" or "3.00", "200" as "$200", "1500" as "1,500", a phone number
 * with its brackets and dashes. Never "3" and "30".
 */
export function samePaddedNumber(typed: string, shown: string | null | undefined): boolean {
  const [a, b] = [typed, shown ?? ''].map(value => value.replace(DRESSING, '').replace(/(?<=\d)-(?=\d)|,(?=\d{3}(?!\d))/g, ''));
  if (![a, b].every(value => /^\d+(\.\d+)?$/.test(value))) return false;
  // Compared as text: long numbers lose digits as floats.
  const plain = (value: string) => value.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  // A field that drops the leading zero of a longer value (a postcode "02134" shown as "2134") changed it.
  return plain(a) === plain(b) && (a.length <= 2 || !a.startsWith('0') || b.startsWith('0'));
}

/** Actions that can change the page; they get a settle read and a validation. */
export function isMutatingAction(actionName: string): boolean {
  return MUTATING_ACTIONS.has(actionName);
}

export function validateActionOutcome(input: ValidateActionOutcomeInput): ActionResult {
  const { actionName, actionArgs, before, after, result } = input;

  if (result.error) {
    const staleElement = isStaleElementError(result.error);
    return cloneWithValidation(
      result,
      'failed',
      staleElement ? 'replan' : 'retry_reobserve',
      [evidence('error', false, result.error)],
      staleElement
        ? `${result.error}. The DOM changed after this index was selected; re-observe and choose a current target instead of retrying the same index.`
        : result.error,
    );
  }

  if (!isMutatingAction(actionName)) {
    return cloneWithValidation(result, 'not_applicable', 'none', []);
  }

  // A search service answers with results as data and leaves the tab alone; the handler marks that result passed, and
  // a page that did not change is expected (it was read as a failed navigation, and every search forced a re-plan).
  if (actionName === 'search_web' && result.validated === 'passed') return result;

  const args = isObject(actionArgs) ? actionArgs : {};
  const index = typeof args.index === 'number' ? args.index : undefined;
  const beforeObservation = ensureBrowserObservation(before);
  const afterObservation = ensureBrowserObservation(after);
  // A read with no URL was taken mid-navigation; nothing in it is evidence of a change.
  const readable = Boolean(after.url);
  const changedUrl = urlChanged(before, after);
  const docChanged = readable && beforeObservation.documentFingerprint !== afterObservation.documentFingerprint;
  const layoutChanged = readable && beforeObservation.layoutFingerprint !== afterObservation.layoutFingerprint;
  // Clicking scrolls the target into view first, so layout alone always moves: a click passes on content changes only.
  const contentChanged = readable && beforeObservation.contentFingerprint !== afterObservation.contentFingerprint;
  const openedNewTab = hasNewTab(before, after);

  if (after.dialog && !before.dialog) {
    return cloneWithValidation(result, 'passed', 'none', [
      evidence('modal_or_menu_change', true, `A JavaScript ${after.dialog.type} dialog opened.`),
    ]);
  }

  if (actionName === 'handle_dialog') {
    const passed = !after.dialog;
    return cloneWithValidation(
      result,
      passed ? 'passed' : 'failed',
      passed ? 'none' : 'retry_reobserve',
      [evidence('modal_or_menu_change', passed, passed ? 'The dialog is closed.' : 'The dialog is still open.')],
      passed ? null : 'The dialog is still open.',
    );
  }

  if (actionName === 'go_to_url' && args.new_tab === true) {
    const passed = openedNewTab || before.tabId !== after.tabId;
    return cloneWithValidation(
      result,
      passed ? 'passed' : 'failed',
      passed ? 'none' : 'retry_reobserve',
      [evidence('new_tab', passed, passed ? 'A new tab or active tab transition was observed.' : 'No new tab or active tab transition was observed.')],
      passed ? null : 'Opening the address in a new tab did not create or activate a tab.',
    );
  }

  if (NAVIGATION_ACTIONS.includes(actionName)) {
    const alreadyThere = actionName === 'go_to_url' && sameUrl(args.url, after.url);
    const passed = changedUrl || docChanged || alreadyThere;
    return cloneWithValidation(
      result,
      passed ? 'passed' : 'failed',
      passed ? 'none' : 'retry_reobserve',
      [
        evidence('url_change', passed, passed ? 'The page is at the requested location.' : 'Navigation did not change the active URL.', before.url, after.url),
        evidence('document_change', docChanged, docChanged ? 'Navigation changed the document fingerprint.' : 'Document fingerprint did not change.'),
      ],
      passed ? null : 'Navigation produced no observable URL or document change.',
    );
  }

  if (actionName === 'switch_tab') {
    const expected = typeof args.tab_id === 'number' ? args.tab_id : undefined;
    const closing = args.action === 'close';
    const passed = expected !== undefined && (closing ? !after.tabs.some(tab => tab.id === expected) : after.tabId === expected);
    return cloneWithValidation(
      result,
      passed ? 'passed' : 'failed',
      passed ? 'none' : 'retry_reobserve',
      [
        closing
          ? evidence('active_tab', passed, passed ? 'Requested tab is closed.' : 'Requested tab still exists.')
          : evidence('active_tab', passed, passed ? 'Requested tab is active.' : 'Requested tab is not active.', before.tabId, after.tabId),
      ],
      passed ? null : closing ? 'Close-tab action did not close the requested tab.' : 'Switch-tab action did not activate the requested tab.',
    );
  }

  // Typing and selecting are verified by the handler on the live element; the accessibility tree masks passwords
  // and lags behind framework-controlled inputs.
  if (actionName === 'input_text' || actionName === 'fill_form') {
    const readBack = result.evidence.find(item => item.kind === 'target_value');
    if (!readBack) {
      return cloneWithValidation(result, 'unknown', 'retry_reobserve', [], 'The field value was not read back; check the page before typing again.');
    }
    if (readBack.passed) {
      return cloneWithValidation(result, 'passed', 'none', []);
    }
    const shown = readBack.after as { actualLength?: number; actual?: string } | undefined;
    if (shown?.actualLength === 0) {
      return cloneWithValidation(result, 'failed', 'retry_reobserve', [], 'The field is still empty after typing.');
    }
    // A different value is usually the site reformatting the input (dates, phone numbers), so it is not a failure.
    return cloneWithValidation(
      result,
      'unknown',
      'retry_reobserve',
      [],
      shown?.actual !== undefined
        ? `The field now shows "${shown.actual}"; check whether that is acceptable before typing again.`
        : 'The field shows a different value than the typed text; check the page before typing again.',
    );
  }

  if (actionName === 'select_dropdown_option' || actionName === 'apply_filter') {
    const selection = result.evidence.find(item => item.kind === 'selection');
    // A select that switches views can navigate away, so the option cannot be read back; the new address confirms it.
    if (!selection?.passed && changedUrl && actionName === 'select_dropdown_option') {
      return cloneWithValidation(result, 'passed', 'none', [evidence('url_change', true, 'The selection opened a new address.', before.url, after.url)]);
    }
    return selection?.passed
      ? cloneWithValidation(result, 'passed', 'none', [])
      : cloneWithValidation(result, 'unknown', 'retry_reobserve', [], 'The option was clicked but the control does not show it yet (a page that redraws, or words it differently). Look at the page for the effect (the order of the list, the filter shown) before choosing it again: choosing the same option again changes nothing.');
  }

  if (SCROLL_ACTIONS.includes(actionName)) {
    // A scroll to a text reports itself whether or not the view moved (the text may already be in view).
    if (typeof args.text === 'string' && args.text) {
      return cloneWithValidation(result, 'passed', 'none', [
        evidence('scroll_delta', true, 'The page was searched for the text and scrolled to it if it was there.'),
      ]);
    }
    // Scrolling inside an element leaves the window position unchanged; only the page content can show it.
    if (index !== undefined) {
      return layoutChanged
        ? cloneWithValidation(result, 'passed', 'none', [evidence('scroll_delta', true, 'The scrolled content changed.')])
        : cloneWithValidation(
          result,
          'unknown',
          'retry_reobserve',
          [evidence('scroll_delta', false, 'No change was visible after scrolling the element.')],
          'No change was visible after scrolling the element.',
        );
    }
    const delta = after.scrollY - before.scrollY;
    const maxScroll = Math.max(0, after.scrollHeight - after.visualViewportHeight);
    const towardsTop = args.direction === 'up' || args.direction === 'top';
    const towardsBottom = args.direction === 'down' || args.direction === 'bottom';
    const slack = scrollEdgeSlack(after.visualViewportHeight);
    const atTop = towardsTop && after.scrollY <= slack;
    const atBottom = towardsBottom && after.scrollY >= maxScroll - slack;
    const boundary = atTop || atBottom;
    const scrollEvidence = [
      evidence('scroll_delta', delta !== 0, delta !== 0 ? 'Scroll position changed.' : 'Scroll position did not change.', before.scrollY, after.scrollY),
      evidence('scroll_boundary', boundary, boundary ? 'The page is at the requested scroll position.' : 'The requested scroll position was not reached.'),
    ];
    if (delta !== 0) return cloneWithValidation(result, 'passed', 'none', scrollEvidence);
    // A scroll that cannot move changed nothing on the page, so it costs no failure budget; the model is told why.
    if (boundary) {
      const edge = atBottom ? 'bottom' : 'top';
      return new ActionResult({
        ...cloneWithValidation(result, 'passed', 'none', scrollEvidence),
        extractedContent: `The page is already at the ${edge}; scrolling ${args.direction} changed nothing.`,
      });
    }
    return cloneWithValidation(
      result,
      'unknown',
      'retry_reobserve',
      scrollEvidence,
      'The page did not scroll: it may be locked behind an open dialog or scroll only inside an element. Use the listed elements by index or scroll that element.',
    );
  }

  if (POINTER_ACTIONS.includes(actionName)) {
    // A toggle already in the state the call asked for: the handler read the control, and nothing was meant to change.
    const settled = result.evidence.find(item => item.kind === 'target_state' && item.passed);
    if (settled && args.desired_state) return cloneWithValidation(result, 'passed', 'none', [settled]);
    // hover, right-click and drag are options of click_element; only a plain click opens the link it points to.
    const plainClick = actionName === 'click_element' && !args.hover && !args.right && args.drop_on === undefined;
    // A link whose address never opened, on a page that did not change either: something swallowed the click. On a
    // single-page app the same click routes in place — the address stays and the content changes — and calling that an
    // overlay sent one live run into twelve false "an overlay intercepted it" verdicts, two needless re-plans and a
    // question to the user about a navigation bar that was never in the way.
    const inPlace = (docChanged || contentChanged) && replacedContent(before, after);
    const intercepted = plainClick && index !== undefined && !inPlace ? interceptedLink(before, after, index, actionArgs) : null;
    if (intercepted) {
      return cloneWithValidation(
        result,
        'unknown',
        'retry_reobserve',
        [evidence('url_change', false, 'The link did not open its address; only the fragment changed.', before.url, after.url)],
        `The link points to ${intercepted}, but the page stayed at the same address: an overlay or interstitial probably intercepted the click. Close it, then check whether the link opened.`,
      );
    }
    if (index !== undefined) {
      const targetFingerprint = actionTargetFingerprint(actionArgs);
      const beforeTargetState = targetState(before, index, targetFingerprint);
      const afterTargetState = targetState(after, index, targetFingerprint);
      if (beforeTargetState && afterTargetState && beforeTargetState !== afterTargetState) {
        return cloneWithValidation(
          result,
          'passed',
          'none',
          [evidence('target_state', true, 'The target element changed state.', beforeTargetState, afterTargetState)],
        );
      }
    }
    // A click that only moved the address fragment (an in-page anchor, an overlay's #hash) or reloaded the same address
    // into the same content did nothing the task can use; passing it hid that from the model in live runs.
    if (plainClick && readable && !openedNewTab && (changedUrl || docChanged)) {
      const withoutFragment = (url: string) => url.split('#')[0];
      const sameAddress = withoutFragment(before.url) === withoutFragment(after.url)
        && withoutFragment(activeTabUrl(before)) === withoutFragment(activeTabUrl(after));
      if (sameAddress && visibleContentKey(before) === visibleContentKey(after)) {
        const fragment = (url: string) => (url.includes('#') ? url.slice(url.indexOf('#')) : 'none');
        const message = changedUrl
          ? `The click only changed the address fragment (${fragment(before.url)} to ${fragment(after.url)}); the page content did not change.`
          : 'The click left the page at the same address with the same content as before (it was re-rendered or reloaded, nothing else).';
        const unchanged = cloneWithValidation(
          result,
          'unknown',
          'retry_reobserve',
          [evidence(changedUrl ? 'url_change' : 'document_change', false, message, before.url, after.url)],
          `${message} Do not count it as progress; check the page and try another element or route.`,
        );
        unchanged.extractedContent = `${result.extractedContent ?? ''} ${message}`.trim();
        return unchanged;
      }
    }
    if (changedUrl || docChanged || contentChanged || openedNewTab) {
      return cloneWithValidation(
        result,
        'passed',
        'none',
        [
          evidence('url_change', changedUrl, changedUrl ? 'Action changed URL.' : 'URL did not change.', before.url, after.url),
          evidence('document_change', docChanged || contentChanged, docChanged || contentChanged ? 'Action changed the page content.' : 'Page content did not change.'),
          evidence('new_tab', openedNewTab, openedNewTab ? 'Action opened a new tab.' : 'No new tab opened.'),
        ],
      );
    }
    // Many valid actions change nothing visible (focusing, closing an already closed menu); the planner decides after two.
    return cloneWithValidation(
      result,
      'unknown',
      'retry_reobserve',
      [evidence('document_change', false, 'No URL, content, element state or tab change was observed after the action.')],
      `${actionName} was sent, but the page did not visibly change. Check the page state before repeating it.`,
    );
  }

  return cloneWithValidation(result, 'not_applicable', 'none', []);
}

export function shouldStopAfterValidation(result: ActionResult, actionName: string): boolean {
  return isMutatingAction(actionName) && (result.validated === 'failed' || result.validated === 'unknown');
}

