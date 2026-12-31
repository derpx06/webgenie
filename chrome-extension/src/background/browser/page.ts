import 'webextension-polyfill';
import {
  connect,
  ExtensionTransport,
  type HTTPRequest,
  type HTTPResponse,
  type ProtocolType,
  type KeyInput,
} from 'puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js';
import type { Browser } from 'puppeteer-core/lib/esm/puppeteer/api/Browser.js';
import type { Page as PuppeteerPage } from 'puppeteer-core/lib/esm/puppeteer/api/Page.js';
import type { ElementHandle } from 'puppeteer-core/lib/esm/puppeteer/api/ElementHandle.js';
import type { JSHandle } from 'puppeteer-core/lib/esm/puppeteer/api/JSHandle.js';
import type { CDPSession } from 'puppeteer-core/lib/esm/puppeteer/api/CDPSession.js';
import type { Dialog } from 'puppeteer-core/lib/esm/puppeteer/api/Dialog.js';
import {
  removeHighlights as _removeHighlights,
  getScrollInfo as _getScrollInfo,
  scrollPage,
  drawHighlightOverlaysViaCoordinates,
} from './dom/service';
import { DOMElementNode, DOMTextNode, resolveByIdentity, type DOMState } from './dom/views';
import { blocksToMarkdown, extractReadBlocks, findNextPageHref, type ReadBlock } from './dom/read-page';
import {
  type BrowserContextConfig,
  DEFAULT_BROWSER_CONTEXT_CONFIG,
  type PageDialog,
  type PageState,
  URLNotAllowedError,
} from './views';
import { createLogger } from '@src/background/log';
import { record } from '@src/background/trace';
import type { SinceRead } from '../agent/validation/settling';
import { closeOption, explainAttachFailure, isUrlAllowed, isNewTabPage, registrableDomain } from './util';
import { NetworkLog, type NetRecord, type Trouble } from './network-log';
import { getAXTreeState, SECRET_AUTOCOMPLETE, SECRET_LABEL } from './chromium-apis/ax-tree-extractor';
import { pruneAXTree } from './dom/ax-tree-pruner';
import type { AgentPointerMessage } from '@extension/storage';
import type { IBrowserAdapter } from '../adapters/IBrowserAdapter';
import type { IStorageProvider } from '../adapters/IStorageProvider';
import { ChromeBrowserAdapter } from '../adapters/ChromeBrowserAdapter';
import { ChromeStorageProvider } from '../adapters/ChromeStorageProvider';


const logger = createLogger('Page');

/** A part of the viewport a screenshot shows, in CSS pixels from its top left, and whether to label what is in it. */
export interface ScreenshotOptions {
  clip?: { x: number; y: number; width: number; height: number };
  /** The page scroll the clip was measured at, so the element labels can be matched to it. */
  scrollY?: number;
  /** False leaves the index boxes off; the default draws them, as a whole-page screenshot always has. */
  annotate?: boolean;
}

/** The label boxes to draw: every element with a measured box, or, when the screenshot is clipped, only those it shows. */
export function highlightRects(
  selectorMap: Map<number, DOMElementNode>,
  shot?: ScreenshotOptions | null,
): Array<{ index: number; x: number; y: number; w: number; h: number }> {
  const rects: Array<{ index: number; x: number; y: number; w: number; h: number }> = [];
  // The clip is in viewport pixels and the boxes in page pixels, so the scroll at capture time joins them.
  const clip = shot?.clip;
  const top = clip ? clip.y + (shot?.scrollY ?? 0) : 0;
  for (const [index, element] of selectorMap.entries()) {
    const box = element.pageCoordinates;
    if (!box) continue;
    if (clip) {
      const left = box.center.x - box.width / 2;
      const boxTop = box.center.y - box.height / 2;
      if (left > clip.x + clip.width || left + box.width < clip.x) continue;
      if (boxTop > top + clip.height || boxTop + box.height < top) continue;
    }
    rects.push({ index, x: box.center.x, y: box.center.y, w: box.width, h: box.height });
  }
  return rects;
}

/** A region clamped to the viewport: a clip that reaches past it makes Chrome capture nothing at all. */
export function clampClip(
  region: ScreenshotOptions['clip'],
  view: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  if (!region) return { x: 0, y: 0, width: view.width, height: view.height };
  const x = Math.max(0, Math.min(region.x, view.width - 1));
  const y = Math.max(0, Math.min(region.y, view.height - 1));
  return {
    x,
    y,
    width: Math.max(1, Math.min(region.width + Math.min(0, region.x), view.width - x)),
    height: Math.max(1, Math.min(region.height + Math.min(0, region.y), view.height - y)),
  };
}

/**
 * Runs in the page: one JavaScript value as text a model can read. DOM nodes become their tag, identifying attributes
 * and text instead of `{}`, lists and objects are walked to a fixed depth, cycles are named, and the whole thing is cut
 * to `cap` characters, because an unbounded value is an unbounded prompt.
 */
export function serializeForModel(value: unknown, cap: number): string {
  const seen = new WeakSet<object>();
  const MAX_ITEMS = 100;
  const flat = (text: string, chars: number) => text.replace(/\s+/g, ' ').trim().slice(0, chars);

  const plain = (node: unknown, depth: number): unknown => {
    if (node === undefined) return '(undefined)';
    if (node === null || typeof node === 'boolean' || typeof node === 'number' || typeof node === 'string') return node;
    if (typeof node === 'function') return `[function ${(node as { name?: string }).name ?? ''}]`;
    if (typeof node === 'bigint' || typeof node === 'symbol') return String(node);
    const object = node as object;
    if (seen.has(object)) return '[circular]';
    seen.add(object);
    if (typeof Element !== 'undefined' && object instanceof Element) {
      const attributes = ['id', 'name', 'type', 'role', 'aria-label', 'href', 'value', 'class']
        .map(name => {
          const value = object.getAttribute(name);
          return value ? ` ${name}="${flat(value, 60)}"` : '';
        })
        .join('');
      return `<${object.tagName.toLowerCase()}${attributes}>${flat(object.textContent ?? '', 150)}`;
    }
    if (typeof Node !== 'undefined' && object instanceof Node) return flat((object as Node).textContent ?? '', 200);
    if (object instanceof Error) return `${object.name}: ${object.message}`;
    if (depth >= 5) return '[…]';
    const items =
      Array.isArray(object) ? object
        : object instanceof Set ? [...object]
          : typeof (object as ArrayLike<unknown>).length === 'number' && typeof (object as { item?: unknown }).item === 'function'
            ? Array.from(object as ArrayLike<unknown>)
            : null;
    if (items) {
      const shaped: unknown[] = items.slice(0, MAX_ITEMS).map(item => plain(item, depth + 1));
      if (items.length > MAX_ITEMS) shaped.push(`…${items.length - MAX_ITEMS} more`);
      return shaped;
    }
    const entries = object instanceof Map ? [...object].slice(0, MAX_ITEMS) : Object.keys(object).slice(0, MAX_ITEMS).map(key => [key, (object as Record<string, unknown>)[key]] as const);
    const shaped: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      try {
        shaped[String(key)] = plain(item, depth + 1);
      } catch {
        shaped[String(key)] = '[unreadable]';
      }
    }
    return shaped;
  };

  let text: string;
  try {
    const shaped = plain(value, 0);
    text = typeof shaped === 'string' ? shaped : (JSON.stringify(shaped) ?? String(shaped));
  } catch (error) {
    text = `[the value could not be read: ${error instanceof Error ? error.message : String(error)}]`;
  }
  return text.length > cap ? `${text.slice(0, cap)}…(cut at ${cap} characters)` : text;
}

/**
 * The frames a script can run in. A frame with no address yet (a lazy or blocked iframe) has no document to answer: every
 * call into it waits for its whole timeout, which made each read of such a page cost 4 s instead of 0.2 s in a live run.
 */
/** What a third party leaves unanswered (a tracker, a captcha script) holds a still page's read no longer than this. */
const FOREIGN_WAIT_MS = 1500;

interface ChangeWatch {
  changed(): boolean;
}

/**
 * Runs in the page: notes from now on whether anything a read would show has changed. The observer stops at the first
 * change, so it costs the page nothing after that. What it cannot see (a closed shadow root) makes it say changed.
 */
export function watchChanges(): ChangeWatch {
  // The agent's own overlay moves all the time and is no part of the page.
  const overlay = 'webgenie-agent-overlay';
  const ours = (node: Node | null | undefined) => (node as Element | null)?.id === overlay || ((node?.getRootNode() as ShadowRoot | undefined)?.host?.id === overlay);
  const relevant = (records: MutationRecord[]) =>
    records.some(({ type, target, addedNodes, removedNodes }) =>
      type === 'childList' ? [...Array.from(addedNodes), ...Array.from(removedNodes)].some(node => !ours(node)) : !ours(target),
    );
  const roots: (Document | ShadowRoot)[] = [document];
  const panels: Element[] = [];
  let blind = false;
  for (const root of roots) {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.id === overlay) continue;
      if (el.clientHeight > 200 && el.scrollHeight > el.clientHeight + 40) panels.push(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
      else if (el.localName.includes('-') && el.childNodes.length === 0 && el.getBoundingClientRect().height > 0) blind = true;
    }
  }
  // Form values, focus, scrolling and animations change what a read shows without touching the tree.
  const shown = () => {
    const fields = roots.flatMap(root => Array.from(root.querySelectorAll<HTMLInputElement>('input, textarea, select, option, details, dialog')));
    return [
      location.href,
      document.title,
      Math.round(scrollY),
      ...panels.map(el => Math.round(el.scrollTop)),
      document.documentElement?.scrollHeight,
      ...fields.map(el => `${el.value}|${el.checked}|${(el as unknown as HTMLOptionElement).selected}|${el.disabled}`),
    ].join('\n');
  };
  const before = shown();
  const focus = document.activeElement;
  let touched = false;
  const observer = new MutationObserver(records => {
    if (!relevant(records)) return;
    touched = true;
    observer.disconnect();
  });
  for (const root of roots) observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  const moving = () =>
    document.getAnimations().some(animation => animation.playState === 'running' && !ours((animation.effect as KeyframeEffect | null)?.target) && animation.effect?.getComputedTiming().iterations !== Infinity);
  return { changed: () => blind || touched || relevant(observer.takeRecords()) || document.activeElement !== focus || moving() || shown() !== before };
}

const answeringFrames = (page: PuppeteerPage) => page.frames().filter(frame => !frame.detached && frame.url());

/** How long the element count must hold for the page to count as still. */
const STILL_MS = 100;
/** A navigation this old no longer waits for deferred scripts once the parsed page has held still for PARSED_STILL_MS. */
const SLOW_NAVIGATION_MS = 8000;
const PARSED_STILL_MS = 2000;
/** A navigation stopped by the firewall this soon after the agent acted is the agent's, and is reported to it. */
const ACTED_MS = 5000;

/** Navigations wait for the document to be parsed; the next page read waits for the network to go idle. */
const NAVIGATION_OPTIONS = { waitUntil: 'domcontentloaded' as const, timeout: 15000 };

/** How long a gesture that asked for a new window waits for the browser to create its tab. */
const NEW_TAB_WAIT_MS = 2000;

/**
 * Runs in the page: the body's text, then the rendered text of each open shadow root (slotted content included),
 * labelled with its host like frames are, so text a web component renders is readable and locatable.
 * ponytail: shadow sections skip visibility checks and cap at 20 hosts / 500 chars each.
 */
function pageTextWithShadowRoots(): string {
  const text = document.body?.innerText ?? '';
  const hosts: Element[] = [];
  const collect = (root: Document | ShadowRoot) =>
    root.querySelectorAll('*').forEach(el => {
      if (el.shadowRoot) {
        hosts.push(el);
        collect(el.shadowRoot);
      }
    });
  collect(document);
  const rendered = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node instanceof Element && ['STYLE', 'SCRIPT', 'TEMPLATE'].includes(node.tagName)) return '';
    if (node instanceof HTMLSlotElement) {
      const assigned = node.assignedNodes({ flatten: true });
      return (assigned.length > 0 ? assigned : Array.from(node.childNodes)).map(rendered).join(' ');
    }
    const children = node instanceof Element && node.shadowRoot ? [node.shadowRoot] : Array.from(node.childNodes);
    return children.map(rendered).join(' ');
  };
  const sections = hosts
    .slice(0, 20)
    .map(host => {
      const inner = rendered(host.shadowRoot as ShadowRoot).replace(/\s+/g, ' ').trim().slice(0, 500);
      return inner ? `[Shadow root of <${host.tagName.toLowerCase()}>] ${inner}` : '';
    })
    .filter(Boolean);
  return [text, ...sections].join('\n');
}

/**
 * Runs in the page and must stay self-contained: hides the text of password, card and one-time-code fields, open shadow
 * roots included, by the rule the element list uses (holdsSecret). Only inline style properties are touched, through
 * the CSSOM, which a page's content security policy allows; what they held is kept on the element for the way back.
 */
export function maskSecretFields(autocomplete: string, label: string): void {
  const byAutocomplete = new RegExp(autocomplete, 'i');
  const byName = new RegExp(label, 'i');
  const fields =
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';
  const walk = (root: Document | ShadowRoot) =>
    root.querySelectorAll<HTMLInputElement>('*').forEach(el => {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!el.matches(fields) || el.hasAttribute('data-webgenie-mask')) return;
      const labelledBy = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
      const names = [
        el.getAttribute('aria-label'),
        el.getAttribute('name'),
        el.getAttribute('placeholder'),
        el.getAttribute('title'),
        ...Array.from(el.labels ?? [], item => item.textContent),
        ...labelledBy.map(id => (root as Document).getElementById(id)?.textContent),
      ]
        .join(' ')
        // As spokenName in the extractor: "creditCardNumber" and "card_cvc" are words.
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/_/g, ' ');
      const hint = el.getAttribute('autocomplete') ?? '';
      const passwordHint = /\b(current|new)-password\b/i.test(hint) && /pass/i.test(names);
      if (el.tagName === 'SELECT' || (el.type !== 'password' && !passwordHint && !byAutocomplete.test(hint) && !byName.test(names))) return;
      // The transition goes first: a field that fades its colour would still be readable when the picture is taken.
      const properties = ['transition', 'color', '-webkit-text-fill-color', 'text-shadow', '-webkit-text-security'];
      const before = properties.map(name => [name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name)]);
      el.setAttribute('data-webgenie-mask', JSON.stringify({ styled: el.hasAttribute('style'), before }));
      ['none', 'transparent', 'transparent', 'none', 'disc'].forEach((value, i) => el.style.setProperty(properties[i], value, 'important'));
    });
  walk(document);
}

/** The way back from maskSecretFields; runs in the page and must stay self-contained. */
export function unmaskSecretFields(): void {
  const walk = (root: Document | ShadowRoot) =>
    root.querySelectorAll<HTMLElement>('*').forEach(el => {
      if (el.shadowRoot) walk(el.shadowRoot);
      const saved = el.getAttribute('data-webgenie-mask');
      if (saved === null) return;
      const { styled, before } = JSON.parse(saved) as { styled: boolean; before: [string, string, string][] };
      for (const [name, value, priority] of before) {
        if (value) el.style.setProperty(name, value, priority);
        else el.style.removeProperty(name);
      }
      if (!styled) el.removeAttribute('style');
      el.removeAttribute('data-webgenie-mask');
    });
  walk(document);
}

/** What submitting the form around an element would involve, read from the live page. */
export interface FormCommitInfo {
  inForm: boolean;
  /** The element (or the button it sits in) submits that form. */
  isSubmitter: boolean;
  /** The form asks for payment card or bank details. */
  paymentFields: boolean;
  submitLabels: string[];
  /** The page would not let the form be read. The commit gate treats that as "this may commit": it fails closed. */
  unreadable?: boolean;
  /**
   * The page is somewhere money changes hands: a payment processor's frame, an iframe granted the Payment Request
   * API, or a checkout address. Read from the page as a whole, because a hosted card field is never in the form.
   */
  paymentContext?: boolean;
  /** The element this action targets is itself a card, CVC or bank field. */
  targetIsPaymentField?: boolean;
  /** The form is a search form (role search, a search field, or a search address): submitting it searches. */
  searchForm?: boolean;
  /** What the button or link this action targets (or that has focus) says: Enter and Space press it, in a form or not. */
  targetLabel?: string;
}

/** Hosts that serve hosted payment fields. Their presence in any frame means this page can take money. */
/**
 * Whether a frame is drawn where the user could type into it. Payment scripts (Stripe.js, wallet buttons) load hidden
 * helper frames on ordinary pages, and those made every form on the page look like a checkout: picking a city in a
 * travel search was asked about as a payment, and the task ended there. A card field is always visible. Unknown = shown.
 */
export async function shownFrame(frame: { frameElement(): Promise<{ boundingBox(): Promise<{ width: number; height: number } | null>; dispose(): Promise<void> } | null> }): Promise<boolean> {
  try {
    const element = await frame.frameElement();
    if (!element) return true;
    const box = await element.boundingBox();
    await element.dispose();
    return !!box && box.width >= 40 && box.height >= 20;
  } catch {
    return true;
  }
}

const PAYMENT_HOSTS = [
  /(^|\.)stripe\.com$/i,
  /(^|\.)js\.stripe\.com$/i,
  /(^|\.)checkout\.stripe\.com$/i,
  /(^|\.)adyen\.com$/i,
  /(^|\.)braintreegateway\.com$/i,
  /(^|\.)braintree-api\.com$/i,
  /(^|\.)paypal\.com$/i,
  /(^|\.)paypalobjects\.com$/i,
  /(^|\.)squareup\.com$/i,
  /(^|\.)squarecdn\.com$/i,
  /(^|\.)checkout\.com$/i,
  /(^|\.)klarna\.com$/i,
  /(^|\.)worldpay\.com$/i,
  /(^|\.)razorpay\.com$/i,
  /(^|\.)mollie\.com$/i,
  /(^|\.)2checkout\.com$/i,
  /(^|\.)amazonpay\.[a-z.]+$/i,
  /(^|\.)pay\.google\.com$/i,
];

/** A top-level address that is a checkout, in the shapes sites actually use. */
const CHECKOUT_URL = /\/(?:checkout|check-out|payment|payments|billing|place-?order|order\/(?:review|confirm|payment)|cart\/(?:checkout|pay|order))(?:[/?#]|$)|\/(?:kasse|caisse|pagar|pagamento|betalen)(?:[/?#]|$)/i;

/** Runs in the page: must stay self-contained. Without a start element, follows focus into shadow roots and same-origin frames. */
const inspectForm = (start: Element | null): FormCommitInfo => {
  let el: Element | null = start ?? document.activeElement;
  while (!start && el) {
    if (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    else if (el instanceof HTMLIFrameElement && el.contentDocument?.activeElement) el = el.contentDocument.activeElement;
    else break;
  }
  const submitter = el?.closest('button, input[type="submit"], input[type="image"]') as HTMLButtonElement | HTMLInputElement | null;
  const form = submitter?.form ?? (el as HTMLInputElement | null)?.form ?? el?.closest('form') ?? null;
  const pressed = el?.closest('button, a, [role="button"], [role="link"], [role="menuitem"], input[type="submit"], input[type="button"], input[type="image"]') as HTMLInputElement | null;
  // The accessible name first, as a click is judged: an icon button's text is only its picture.
  const targetLabel = (pressed?.getAttribute('aria-label') || pressed?.innerText || pressed?.value || pressed?.title || '').trim().slice(0, 100);
  if (!form) return { inForm: false, isSubmitter: false, paymentFields: false, submitLabels: [], targetLabel };
  const controls = Array.from(form.elements) as HTMLInputElement[];
  const submits = (c: Element) => (c.tagName === 'BUTTON' && (c as HTMLButtonElement).type === 'submit') || (c.tagName === 'INPUT' && ['submit', 'image'].includes((c as HTMLInputElement).type));
  const describe = (c: HTMLInputElement) => `${c.autocomplete ?? ''} ${c.name ?? ''} ${c.id} ${c.getAttribute('aria-label') ?? ''} ${c.placeholder ?? ''}`;
  const isPayment = (c: HTMLInputElement) =>
    /\bcc-|card.?(number|num)|cc.?num|\bcvc\b|\bcvv\b|\bcsc\b|\biban\b|security.?code|\bsort.?code\b|\brouting.?number\b|\bbank.?account\b/i.test(describe(c));
  return {
    targetLabel,
    inForm: true,
    isSubmitter: !!submitter && submits(submitter),
    paymentFields: controls.some(isPayment),
    // The element this action targets, rather than the form around it: typing a card number is itself something the
    // agent does not do, whatever the submit button later says.
    targetIsPaymentField: !!el && isPayment(el as HTMLInputElement),
    searchForm:
      form.getAttribute('role') === 'search' ||
      !!form.closest('[role="search"]') ||
      controls.some(c => c.type === 'search' || c.getAttribute('role') === 'searchbox') ||
      /search/i.test(form.getAttribute('action') ?? ''),
    submitLabels: controls
      .filter(submits)
      .map(c => ((c as HTMLElement).innerText || c.value || c.getAttribute('aria-label') || '').trim())
      .filter(Boolean),
  };
};

/** What a mouse gesture caused besides changing the page. */
export interface MouseOutcome {
  dialog?: PageDialog;
  fileChooser: boolean;
  /** The tab the gesture opened, once the browser has created it. */
  newTabId?: number;
  /** The pop-up that lay over the element and was closed first, by its name. */
  closedPopup?: string;
  /** The element has no box to press, so it was pressed the way a screen reader does it. */
  unseen?: boolean;
}

export interface InputOutcome {
  matched: boolean;
  secret: boolean;
  actualLength: number;
  /** The field's value after typing; null for password fields. */
  actual: string | null;
}

const MODIFIER_KEYS: Record<string, KeyInput> = {
  ctrl: 'Control',
  control: 'Control',
  shift: 'Shift',
  alt: 'Alt',
  option: 'Alt',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  super: 'Meta',
};

const NAMED_KEYS: Record<string, KeyInput> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}` as KeyInput])),
};

const BACKGROUND_URL_PARTS = [
  'analytics', 'tracking', 'telemetry', 'doubleclick', 'adsystem', 'adserver', 'advertising', 'facebook.com/plugins',
  'platform.twitter', 'linkedin.com/embed', 'livechat', 'zendesk', 'intercom', 'crisp.chat', 'hotjar',
  'push-notifications', 'onesignal', 'pushwoosh', 'webrtc', 'rtmp://', 'wss://',
  // Ad exchanges and session recorders that held live reads to their cap.
  'googlesyndication', 'googleadservices', 'google.com/pagead', 'google.com/ccm', 'adtrafficquality', 'clarity.ms',
  'contentsquare', 'demdex.net', 'adsrvr.org', 'bidswitch.net', 'openx.net', 'doubleverify', 'bat.bing.com',
];
/** Short words count only as a whole part of the address: "ping" is not "shopping". */
const BACKGROUND_URL_WORDS = /(^|[^a-z])(ping|alive|heartbeat|beacon|metrics)([^a-z]|$)/;

/** A request a page keeps making on its own, which settling must not wait for. A CDN is not one: apps load from it. */
export function isBackgroundRequest(url: string): boolean {
  const lower = url.toLowerCase();
  return BACKGROUND_URL_PARTS.some(part => lower.includes(part)) || BACKGROUND_URL_WORDS.test(lower);
}

/**
 * Parses a key or shortcut ("Enter", "page down", "Control+Shift+T", "Control++") into puppeteer key names.
 * Named keys are case-insensitive; single characters keep their case; modifiers are never swapped per OS.
 */
export function normalizeKeyCombo(combo: string): { modifiers: KeyInput[]; key: KeyInput } {
  // A bare space is the Space key: told to press Space on a hidden checkbox, a live run sent " " three times and each
  // was refused as "No key given".
  if (combo.length > 0 && combo.trim() === '') return { modifiers: [], key: 'Space' as KeyInput };
  const trimmed = combo.trim();
  const parts = trimmed === '+' ? ['+'] : trimmed.endsWith('++') ? [...trimmed.slice(0, -2).split('+'), '+'] : trimmed.split('+');
  const names = parts.map(part => (part === '+' ? part : part.trim())).filter(Boolean);
  if (names.length === 0) {
    throw new Error('No key given');
  }
  const lookup = (name: string) => name.toLowerCase().replace(/[\s_-]/g, '');
  const modifiers = names.slice(0, -1).map(name => {
    const modifier = MODIFIER_KEYS[lookup(name)];
    if (!modifier) throw new Error(`Unknown modifier "${name}". Use Control, Shift, Alt or Meta.`);
    return modifier;
  });
  const last = names[names.length - 1];
  const key = last.length === 1 ? (last as KeyInput) : (NAMED_KEYS[lookup(last)] ?? MODIFIER_KEYS[lookup(last)]);
  if (!key) {
    throw new Error(`Unknown key "${last}". Use a single character or one of: ${[...new Set(Object.values(NAMED_KEYS))].join(', ')}`);
  }
  return { modifiers, key };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Where a pointer action on an element aims; runs in the page and must stay self-contained.
 *
 * An element with a box of its own is its own target. When it has none the page is drawing the control somewhere
 * else — a wrapping label, the div a custom combobox, tile or checkbox renders into, a sibling drawn next to a
 * hidden input — and that surface is what a person clicks. Aiming only at the element's own box made every such
 * control permanently unclickable while still being listed, so the model kept choosing it: four benchmark tasks
 * died that way, one after 38 refused clicks.
 *
 * The chain runs from the most certain surface to the least: the element's own `<label>` (the page states the
 * relation), then a descendant (inside it, so a click there can only mean this control), then the nearest ancestor,
 * then a sibling. Outside surfaces are only taken while they hold no *other* control — a click on them could not
 * mean anything else — and while they are not so large that their centre could be anywhere. Nothing in the chain
 * qualifies: the element is returned unchanged and the caller refuses, which is the honest answer for a control
 * that really is hidden.
 */
export function pointerTarget(el: Element): Element {
  const boxOf = (candidate: Element) => candidate.getBoundingClientRect();
  const hasBox = (candidate: Element) => {
    const rect = boxOf(candidate);
    return rect.width > 0 && rect.height > 0;
  };
  // A visually hidden input keeps a box nobody can click: one pixel, or off the page's top left where no scroll reaches.
  const own = boxOf(el);
  const scroll = typeof window === 'undefined' ? { x: 0, y: 0 } : { x: window.scrollX || 0, y: window.scrollY || 0 };
  if (own.width > 1 && own.height > 1 && !(own.right + scroll.x <= 0 || own.bottom + scroll.y <= 0)) return el;

  // A dropdown library's hidden input: the box drawn around it opens the list, its label only gives it the focus (live, a
  // travel site's "Sorted by" was refused as sitting in a closed panel, and the cheapest was looked for by eye).
  const drawnAround = el.tagName === 'INPUT' && el.getAttribute('role') === 'combobox';
  const label = Array.from((el as HTMLInputElement).labels ?? []).find(hasBox);
  if (label && !drawnAround) return label;
  if (hasBox(el) && !drawnAround) return el;

  // Inside the element: an inline wrapper around positioned content (a link wrapping an absolutely placed image).
  const descendant = Array.from(el.querySelectorAll('*')).find(hasBox);
  if (descendant) return descendant;

  const viewArea = typeof window === 'undefined' ? 0 : (window.innerWidth || 0) * (window.innerHeight || 0);
  const tooLarge = (candidate: Element) => {
    const rect = boxOf(candidate);
    return viewArea > 0 && rect.width * rect.height > viewArea / 2;
  };
  // A surface that contains some other control is that control's, not this element's; ancestors of `el` on the way
  // up are not "other", and the walk stops at them anyway because the nearest one is reached first. The selector is
  // inline because this function is serialized into the page, where module constants do not exist.
  const holdsOtherControl = (candidate: Element) =>
    Array.from(
      candidate.querySelectorAll(
        'a[href],button,input,select,textarea,summary,[onclick],[contenteditable=""],[contenteditable="true"],' +
          '[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="option"],' +
          '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="combobox"],[role="listbox"],' +
          '[role="textbox"],[role="searchbox"],[role="spinbutton"],[role="slider"],[role="treeitem"]',
      ),
    ).some(other => other !== el && !other.contains(el) && !el.contains(other));

  // ponytail: nearest qualifying ancestor, not the one the page gave a click listener — a listener cannot be read
  // from inside the page. The two guards below keep a wrong aim from being actionable; if traces show clicks landing
  // on inert wrappers, prefer an ancestor whose computed `cursor` is `pointer`.
  for (let node = el.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
    if (holdsOtherControl(node) || tooLarge(node)) break;
    if (hasBox(node) && !(drawnAround && (boxOf(node).width < 8 || boxOf(node).height < 8))) return node;
  }
  const sibling = [el.nextElementSibling, el.previousElementSibling].find(
    candidate => candidate && hasBox(candidate) && !tooLarge(candidate) && !holdsOtherControl(candidate),
  );
  return sibling ?? el;
}

/**
 * Keeps scrolling to an element that one scroll did not bring into view; runs in the page and must stay self-contained.
 *
 * A sidebar that sticks to the screen and is taller than it moves along with every scroll, so what sits below its fold
 * only appears where the sidebar's container ends. Each scroll covers part of that way (live: a wine shop's filter list
 * refused "United States" as having no visible area, twice, while the page had 10,000 px left to scroll). It stops as
 * soon as the element is on screen or a scroll moves nothing, so a panel that really is off screen stays refused.
 */
export function scrollPastSticky(el: Element): void {
  const offScreen = () => {
    const { left, top, width, height } = el.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    return width > 0 && height > 0 && (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight);
  };
  // Where everything around the element is: any scroll, of the page or of a box inside it, moves one of them.
  const position = () => {
    const parts: number[] = [];
    for (let node: Element | null | undefined = el; node; node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host) {
      const { left, top } = node.getBoundingClientRect();
      parts.push(Math.round(left), Math.round(top));
    }
    return parts.join();
  };
  for (let tries = 0; tries < 100 && offScreen(); tries++) {
    const before = position();
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (position() === before) return;
  }
}

export interface CoverBlocker {
  /** What covers it is a bar fixed to the screen, not a dialog: scrolling may clear it. */
  bar?: boolean;
  /** Why the pointer action is refused; absent when it can go ahead at `offset`. */
  message?: string;
  /** Labels of the covering layer's buttons, so the model can close it. */
  buttons?: string[];
  /** Something else is on top of the element (not set for a disabled one). */
  covered?: boolean;
  /** Covered only by an empty box that is no dialog or fixed/sticky bar: nothing for the model to close. */
  clickThrough?: boolean;
  /** Covered by an empty layer fixed over the whole window: the page's own "loading" screen, which nothing closes. */
  loading?: boolean;
  /** The element sits in a panel that is closed; `buttons` then names what opens it. */
  collapsed?: boolean;
  /** A point inside the element, from its top-left corner, that is not covered (the centre is). */
  offset?: { x: number; y: number };
}

/**
 * Why a pointer action on the element must not be sent, or null; runs in the page and must stay self-contained.
 * A covered centre tries four inner points and aims at the first free one. A covered target names what covers it:
 * its own or the focused field's open list, else the covering layer (the nearest dialog or fixed/sticky box, or the
 * open dialog whose backdrop it is) by its accessible name, heading or text, with that layer's buttons. A bare "<div>"
 * did not tell the model what to close (9 of 57 real-site traces). Nothing that holds the target is ever named: a
 * live refusal told the model to close the very dialog its option sat in, and it closed and reopened it until the
 * token cap.
 * An element a closed panel cuts away is not "covered" by what is drawn in its place: it is collapsed, and what opens
 * it is named. `at` checks that one point only (from the element's top-left corner); `wantElement` returns, instead of
 * the verdict, the covering layer or the opener, whose indexed elements the caller lists.
 */
export function coverBlocker(
  el: Element,
  isHover: boolean,
  checkCovered: boolean,
  at?: { x: number; y: number },
  wantElement?: boolean,
): CoverBlocker | null {
  if (!isHover && ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true')) {
    return {
      message:
        'The element is disabled: the page turns it on once what it waits for is done (a required field filled, an option chosen, a term accepted). Do that first, or use another element',
    };
  }
  if (!checkCovered) return null;
  const rect = el.getBoundingClientRect();
  const root = el.getRootNode() as unknown as DocumentOrShadowRoot & ParentNode;
  const x = at ? at.x : rect.width / 2;
  const y = at ? at.y : rect.height / 2;
  const hitAt = (dx: number, dy: number) => root.elementFromPoint(rect.left + dx, rect.top + dy);
  const own = (hit: Element) => hit === el || el.contains(hit) || (hit.closest('label') as HTMLLabelElement | null)?.control === el;
  const coverAt = (dx: number, dy: number) => {
    const hit = hitAt(dx, dy);
    return !hit || own(hit) || hit.contains(el) ? null : hit;
  };
  const clip = (value: string | null | undefined, max = 60) => {
    const text = (value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };

  // The ancestor that cuts the element away entirely: a closed accordion, menu or panel.
  const closedPanel = (): Element | null => {
    let position = getComputedStyle(el).position;
    let node: Element = el;
    for (;;) {
      const parent: Element | undefined = node.parentElement ?? (node.getRootNode?.() as ShadowRoot | undefined)?.host;
      if (!parent || parent.tagName === 'BODY' || parent.tagName === 'HTML' || position === 'fixed') return null;
      node = parent;
      const style = getComputedStyle(parent);
      // An absolutely positioned box is not clipped by a static ancestor, and overflow does nothing without a block box.
      if (position === 'absolute' && style.position === 'static') continue;
      if (style.display === 'contents' || style.display === 'inline') continue;
      position = style.position;
      const box = parent.getBoundingClientRect();
      const closed = (overflow: string | undefined, size: number, outside: boolean) =>
        Boolean(overflow) && overflow !== 'visible' && (size < 1 || (/hidden|clip/.test(overflow!) && outside));
      if (
        closed(style.overflowY, box.height, rect.bottom <= box.top + 1 || rect.top >= box.bottom - 1) ||
        closed(style.overflowX, box.width, rect.right <= box.left + 1 || rect.left >= box.right - 1)
      ) {
        return parent;
      }
    }
  };
  const centre = hitAt(x, y);
  const panel = centre && own(centre) ? null : closedPanel();
  if (panel) {
    const clickable = 'summary, button, [role="button"], [aria-expanded="false"]';
    let opener: Element | null = null;
    // What says it controls the panel (or a wrapper of it), else the control just before it.
    for (let node: Element | null = panel, depth = 0; node && !opener && depth < 3; node = node.parentElement, depth++) {
      const id = node.id?.replace(/["\\]/g, '\\$&');
      if (id) opener = root.querySelector(`[aria-controls~="${id}"], [href="#${id}"], [data-target="#${id}"], [data-bs-target="#${id}"]`);
    }
    for (let node: Element | null = panel, depth = 0; node && !opener && depth < 3; node = node.parentElement, depth++) {
      const before = node.previousElementSibling;
      if (before) opener = before.matches(clickable) ? before : before.querySelector(clickable);
    }
    if (wantElement) return opener as unknown as CoverBlocker | null;
    const label = opener ? clip(opener.getAttribute('aria-label') || (opener as HTMLElement).innerText, 40) : '';
    return {
      collapsed: true,
      message: 'The element is inside a collapsed section or a closed panel, so it is not on screen',
      buttons: label ? [label] : [],
    };
  }

  const hit = coverAt(x, y);
  if (!hit) return null;
  if (!at) {
    for (const [fx, fy] of [
      [0.25, 0.25],
      [0.75, 0.25],
      [0.25, 0.75],
      [0.75, 0.75],
    ]) {
      if (!coverAt(rect.width * fx, rect.height * fy)) return { offset: { x: rect.width * fx, y: rect.height * fy } };
    }
  }

  const tag = (node: Element) => node.tagName.toLowerCase();
  const role = (node: Element) => (node.getAttribute('role') ?? '').toLowerCase();
  // Rendered text: textContent also holds <style> and <script> contents (a live refusal quoted "@media screen and ...").
  const textOf = (node: Element | null) => (node ? ((node as HTMLElement).innerText ?? '') : '');
  const chain: Element[] = [];
  for (let node: Element | null = hit; node && !node.contains(el); node = node.parentElement) chain.push(node);

  // A list a field opened (suggestions, a menu): the target's own, or that of the field being typed into.
  const focused = root.activeElement;
  for (const owner of focused && focused !== el ? [el, focused] : [el]) {
    const ids = `${owner.getAttribute('aria-controls') ?? ''} ${owner.getAttribute('aria-owns') ?? ''}`.split(/\s+/).filter(Boolean);
    const expanded = owner.getAttribute('aria-expanded') === 'true';
    const popup = chain.find(node => (node.id && ids.includes(node.id)) || (expanded && ['listbox', 'menu', 'tree', 'grid'].includes(role(node))));
    if (!popup) continue;
    const list = role(popup) === 'menu' ? 'menu' : 'list of suggestions';
    const field = clip(owner.getAttribute('aria-label') || (owner as HTMLInputElement).placeholder || (owner as HTMLInputElement).name, 40);
    const whose = owner === el ? `its own open ${list}` : `the open ${list} of the focused field${field ? ` "${field}"` : ''}`;
    return { message: `The element is covered by <${tag(hit)}> ${whose}: choose an option from it, or press Escape to close it first` };
  }

  const isDialog = (node: Element) =>
    ['dialog', 'alertdialog'].includes(role(node)) || tag(node) === 'dialog' || node.getAttribute('aria-modal') === 'true';
  const bar = chain.find(node => isDialog(node) || ['fixed', 'sticky'].includes(getComputedStyle(node).position));
  const layer = bar ?? hit;
  // A backdrop has no text of its own: the dialog it belongs to is what to close.
  const openDialog = textOf(layer).trim()
    ? null
    : (Array.from(root.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')).find(
        node => !node.contains(el) && node.getBoundingClientRect().width > 0 && textOf(node).trim(),
      ) ?? null);
  const named = openDialog ?? layer;
  if (wantElement) return named as unknown as CoverBlocker;
  const labelledBy = (named.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map(id => textOf(named.ownerDocument.getElementById(id)))
    .join(' ');
  const name =
    clip(named.getAttribute('aria-label')) ||
    clip(labelledBy) ||
    clip(textOf(named.querySelector('h1, h2, h3, h4, [role="heading"], legend'))) ||
    clip(textOf(named)) ||
    clip(textOf(chain.find(node => textOf(node).trim()) ?? null));
  const kind = isDialog(named) ? 'dialog ' : ['alert', 'banner', 'region', 'complementary'].includes(role(named)) ? `${role(named)} ` : '';
  // Labelled as the accessibility tree names them, so they match the indexes of the page read.
  const buttons = Array.from(named.querySelectorAll('button, a[href], [role="button"], input[type="submit"], input[type="button"]'))
    .map(button => clip(button.getAttribute('aria-label') || textOf(button) || (button as HTMLInputElement).value || button.getAttribute('title'), 1000))
    .filter(label => label && label.length <= 40)
    .slice(0, 6);
  const what = `${kind}${name ? `"${name}"` : ''}`.trim();
  const barred = bar && !isDialog(bar) && !openDialog;
  // A site's own element may keep its words and buttons where a page script cannot see them (live, <ikea-cookie-consent>):
  // that is a notice to answer, not something to wait for.
  const sealed = tag(layer).includes('-') && !/load|spin/.test(tag(layer));
  if (barred && !sealed && !name && buttons.length === 0) {
    const box = bar.getBoundingClientRect();
    if (box.width >= innerWidth * 0.8 && box.height >= innerHeight * 0.8) {
      return { covered: true, loading: true, message: `The element is covered by <${tag(layer)}>, a loading screen over the whole page` };
    }
  }
  const message = openDialog
    ? `The element is covered by <${tag(layer)}> behind the ${what}`
    : `The element is covered by <${tag(layer)}>${what ? ` ${what}` : ''}`;
  return { covered: true, message, buttons, ...(barred && { bar: true }), ...(!bar && !openDialog && !name && buttons.length === 0 && { clickThrough: true }) };
}

/** How long Enter waits for a field's suggestions to catch up with its text. */
const SUGGESTIONS_MS = 1200;

/**
 * Runs in the page. Waits until a field that offers suggestions shows one holding every word typed, as a person does before
 * Enter: pressed sooner, a housing site said it could not find a zip code its list offered 0.7 s later, and a travel site
 * opened the first suggestion for the letters typed so far. Any other field, or none that fits in time, goes on.
 */
export async function suggestionsSettled(field: Element, limit: number): Promise<boolean> {
  if (field.getAttribute('role') !== 'combobox' && !/^(list|both)$/.test(field.getAttribute('aria-autocomplete') ?? '')) return false;
  const typed = ((field as HTMLInputElement).value ?? field.textContent ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (typed.length === 0) return false;
  for (const started = Date.now(); Date.now() - started < limit; ) {
    const shown = Array.from((field.getRootNode() as Document | ShadowRoot).querySelectorAll('[role="option"]')).filter(option => option.getClientRects().length > 0);
    if (shown.some(option => {
      const label = `${option.getAttribute('aria-label') ?? ''} ${option.textContent ?? ''}`.toLowerCase();
      return typed.every(word => label.includes(word));
    })) return true;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  return false;
}

/**
 * The control that closes a pop-up lying over the page (`layer`), or null: only one that says it closes, never a link that
 * leads elsewhere, and not when the pop-up holds something already filled in or chosen, which closing it would lose.
 * ponytail: English labels and the × signs only; in another language the refusal names the buttons, as before. Runs in the
 * page and must stay self-contained.
 */
export function popupCloser(layer: Element): Element | null {
  const position = getComputedStyle(layer).position;
  const dialog = layer.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  if (!dialog && position !== 'fixed' && position !== 'sticky') return null;
  const inUse = Array.from(layer.querySelectorAll('input, textarea, select, [aria-checked="true"], [aria-pressed="true"]')).some(node => {
    const field = node as HTMLInputElement;
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) return true;
    if (field.type === 'checkbox' || field.type === 'radio') return field.checked !== field.defaultChecked;
    if (node.tagName === 'SELECT') return (node as unknown as HTMLSelectElement).selectedIndex > 0;
    return !['hidden', 'submit', 'button', 'image', 'reset'].includes(field.type) && field.value !== field.defaultValue;
  });
  if (inUse) return null;
  const closes = /^(?:[×✕✖✗⨯xX]|(?:close|dismiss)(?: (?:this|the))?(?: (?:dialog|modal|pop-?up|banner|window|message|button|overlay|form|icon))?|no,? thanks|not now|maybe later)$/i;
  for (const node of Array.from(layer.querySelectorAll('button, [role="button"], a, [aria-label], [title], span, div, i, svg'))) {
    const label = node.getAttribute('aria-label') || node.getAttribute('title') || ((node as HTMLElement).innerText ?? '');
    if (label.length > 40 || !closes.test(label.trim())) continue;
    const control = node.closest('button, [role="button"], a') ?? node;
    if (!layer.contains(control) || control === layer) continue;
    const href = control.getAttribute('href');
    if (href && !/^(?:#|javascript:)/i.test(href)) continue;
    const box = control.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) return control;
  }
  return null;
}

/**
 * The key that presses a control no pointer can reach, after focusing it, or null when a pointer can. An app drawn on a
 * canvas keeps its real buttons for screen readers, a pixel or two wide and closed to the mouse: a live run clicked one
 * seven times, and Enter opened it. Nothing is pressed twice, since the point where a click would land is not the control.
 * Runs in the page and must stay self-contained.
 */
export function keyboardOnly(el: Element): 'Enter' | 'Space' | null {
  const { left, top, width, height } = el.getBoundingClientRect();
  if (width <= 0 || width > 4 || height > 4) return null;
  const toggles = el.matches('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"]');
  if (!toggles && !el.matches('button, input[type="button"], input[type="submit"], [role="button"], [role="tab"], [role="menuitem"]')) return null;
  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return null;
  const root = el.getRootNode() as Document | ShadowRoot;
  const hit = root.elementFromPoint(left + width / 2, top + height / 2);
  if (hit && el.contains(hit)) return null;
  (el as HTMLElement).focus();
  // In a frame the control can be its document's active one while the keys still go to the page around it.
  return root.activeElement === el && (window === window.top || el.ownerDocument.hasFocus()) ? (toggles ? 'Space' : 'Enter') : null;
}

/**
 * Scrolls an element out from under a bar fixed to the screen (a header, a "Stay in touch" strip): centring it is not
 * enough at the end of a page or inside a sidebar that sticks. Answers whether it is now clear. Runs in the page and must
 * stay self-contained.
 */
export function scrollClearOfBar(el: Element): boolean {
  const clear = () => {
    const { left, top, width, height } = el.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    const hit = (el.getRootNode() as unknown as DocumentOrShadowRoot).elementFromPoint(x, y);
    return !!hit && (hit === el || el.contains(hit) || (hit.closest('label') as HTMLLabelElement | null)?.control === el);
  };
  const ways = [
    () => el.scrollIntoView({ block: 'end', behavior: 'instant' }),
    () => el.scrollIntoView({ block: 'start', behavior: 'instant' }),
    () => window.scrollTo({ top: 0, behavior: 'instant' }),
    () => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }),
  ];
  return ways.some(way => {
    way();
    return clear();
  });
}

/**
 * Whether the element's box moves from one animation frame to the next: a sliding panel, a carousel or a list still
 * settling would take the click where the element was, not where it is. Runs in the page and must stay self-contained;
 * a frame that never comes (a throttled background tab) counts as still, so nothing is refused for want of an answer.
 */
export function boxMoving(el: Element): Promise<boolean> {
  const box = () => {
    const rect = el.getBoundingClientRect();
    return [rect.left, rect.top, rect.width, rect.height].map(value => Math.round(value)).join(',');
  };
  // A tab nobody sees draws no frame: waiting for one always ran to the limit there, with this same answer.
  if (document.hidden) return Promise.resolve(false);
  const before = box();
  return new Promise(resolve => {
    const giveUp = setTimeout(() => resolve(false), 250);
    requestAnimationFrame(() => {
      clearTimeout(giveUp);
      resolve(box() !== before);
    });
  });
}

/**
 * Whether a navigation is tried once more before anything reads the page: a transient network error, or a server
 * answer of 429 or 5xx. A name that does not resolve or a refused address is not retried: the second try answers
 * the same.
 */
export function needsReload(status?: number, errorMessage?: string): boolean {
  if (errorMessage !== undefined) {
    return /net::ERR_(CONNECTION_(RESET|CLOSED|ABORTED|TIMED_OUT)|TIMED_OUT|EMPTY_RESPONSE|NETWORK_CHANGED|HTTP2_PROTOCOL_ERROR|ADDRESS_UNREACHABLE|SOCKET_NOT_CONNECTED)/i.test(errorMessage);
  }
  return status === 429 || (status !== undefined && status >= 500 && status < 600);
}

/** A picture that takes longer is left out: the read of the page stands without it. */
const SCREENSHOT_CAP_MS = 6_000;

/** How long the cursor is given to reach the point a gesture is about to press (the overlay's short glide is 120 ms, most of it in the first half). */
const POINTER_SETTLE_MS = 100;
/** How long a covered or moving target is given to become clickable before the gesture is refused. */
const CLICK_READY_MS = 1500;
/** The same for a target under the page's own loading screen. */
const LOADING_SCREEN_MS = 8000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * How text goes into a field. Key presses by default: widgets such as datepickers, masks and autocompletes read
 * what was typed from keyboard events and can overwrite a value that arrived without them. One insert for very
 * long text (speed), and for line breaks: a typed one is a press of Enter, which submits a form and sends a chat message.
 */
/**
 * The pause between keystrokes: the text appears as it is typed, over about half a second at most, so what the person
 * watches is the typing itself. The agent waits for all of it, so it is quick rather than lifelike (over 300 characters
 * the text is inserted in one go).
 */
export function typingDelayMs(length: number): number {
  return length <= 0 ? 0 : Math.min(20, Math.floor(450 / length));
}

export function typingMethod(text: string, fieldType: string): 'keys' | 'insert' {
  if (text.length > 300) return 'insert';
  // A rich editor's lines are typed one by one, with Shift+Enter between them (see inputTextNode).
  return /[\r\n]/.test(text) && fieldType !== 'contenteditable' ? 'insert' : 'keys';
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (value: number | string) => String(value).padStart(2, '0');

function isoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

function monthNumber(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

/** yyyy-mm-dd from ISO (2024-05-20, 2024/05/20), numeric (05/20/2024; 20/05/2024 when the first part is over 12) or named (May 20, 2024; 20 May 2024). */
function parseDate(text: string): string | null {
  const t = text.trim().replace(/^[a-z]+,\s*/i, match => (monthNumber(match) ? match : ''));
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t);
  if (m) return +m[1] > 12 ? isoDate(+m[3], +m[2], +m[1]) : isoDate(+m[3], +m[1], +m[2]);
  m = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i.exec(t);
  if (m && monthNumber(m[1])) return isoDate(+m[3], monthNumber(m[1]), +m[2]);
  m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})$/i.exec(t);
  if (m && monthNumber(m[2])) return isoDate(+m[3], monthNumber(m[2]), +m[1]);
  return null;
}

/** HH:MM[:SS] from 24-hour (15:30) or 12-hour (3:30 PM, 3 pm) time. */
function parseTime(text: string): string | null {
  const m = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*([ap])?\.?\s*m?\.?$/i.exec(text.trim());
  if (!m || (!m[2] && !m[4])) return null;
  let hours = +m[1];
  const minutes = +(m[2] ?? 0);
  if (m[4]) {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (m[4].toLowerCase() === 'p' ? 12 : 0);
  }
  if (hours > 23 || minutes > 59 || (m[3] && +m[3] > 59)) return null;
  return `${pad(hours)}:${pad(minutes)}${m[3] ? `:${m[3]}` : ''}`;
}

/** The one number in a written amount ("$1,500", "50%"), or NaN when there is none or more than one. */
function oneNumber(text: string): number {
  // "5k" is not 5, and "1.500,00" is not 1.5.
  if (/\d[km]\b/i.test(text) || /\.\d*,/.test(text)) return NaN;
  const found = /^[^\d+-]*([+-]?\d*\.?\d+)\D*$/.exec(text.trim().replace(/,/g, ''));
  return found ? Number(found[1]) : NaN;
}

/**
 * The value a native date, time, datetime-local or month input takes for text written the way a person would, or null
 * when the text is not such a value. Other input types keep the text. A date field typed key by key goes segment by
 * segment in the locale's order, and failed three times in a row on a real site; its value is set directly instead.
 */
export function toNativeInputValue(text: string, type: string): string | null {
  const t = text.trim();
  switch (type) {
    case 'date':
      return parseDate(t.replace(/T.*$/, ''));
    case 'time':
      return parseTime(t);
    case 'datetime-local': {
      const m = /^(.+?)(?:T|,?\s+at\s+|,\s*|\s+)(\d{1,2}(?::\d{2}){0,2}\s*(?:[ap]\.?m?\.?)?)$/i.exec(t);
      const date = m && parseDate(m[1]);
      const time = m && parseTime(m[2]);
      return date && time ? `${date}T${time}` : null;
    }
    case 'range': {
      // The setter turns anything that is not a bare number into the slider's middle.
      const number = oneNumber(t);
      return Number.isNaN(number) ? null : String(number);
    }
    case 'month': {
      const month = (year: number, value: number) => (value >= 1 && value <= 12 ? `${year}-${pad(value)}` : null);
      let m = /^(\d{4})[-/.](\d{1,2})$/.exec(t);
      if (m) return month(+m[1], +m[2]);
      m = /^(\d{1,2})[-/.](\d{4})$/.exec(t);
      if (m) return month(+m[2], +m[1]);
      m = /^([a-z]+)\.?,?\s+(\d{4})$/i.exec(t);
      return m && monthNumber(m[1]) ? month(+m[2], monthNumber(m[1])) : null;
    }
    default:
      return text;
  }
}

/** A read with at most this many interactive elements may be a page that has not rendered its controls yet. */
export const SPARSE_READ_ELEMENTS = 2;

/**
 * Longest one page read may hold a step. A complete read of a heavy page legitimately spends a few seconds (the
 * accessibility tree of every frame, a retry on an empty DOM, settling a page that renders late), so the cap is set
 * where reads stop being reads: 37 of run r3's reads ran past 10 s, two of them for 221 s and 192 s.
 */
export const READ_STATE_CAP_MS = 10_000;
/**
 * How long one message to a page may go unanswered. Puppeteer's own limit is 180 s: a page whose script never ends held
 * one step for eight minutes, three calls of three minutes each (live, a health site; the page froze under its adverts).
 */
const PAGE_ANSWER_MS = 15_000;

/** A page with no more links than this, no field or button, and less text than this shows nothing of its own. */
const BARE_PAGE_LINKS = 12;
const BARE_PAGE_CHARS = 400;
/** How long a page has to stay blank or behind a layer before the model is told that it will. */
const STUCK_AFTER_S = 5;

/** The site's own requests among these, as the model is told them. */
const ownTroubles = (pageUrl: string, unmet: Trouble[]) => {
  const site = (url: string) => registrableDomain(new URL(url).host);
  return unmet
    .filter(({ url }) => site(url) === site(pageUrl) && !isBackgroundRequest(url))
    .slice(0, 3)
    .map(({ method, url, what }) => `${method} ${url.split('?')[0].slice(0, 100)} (${what})`)
    .join('; ');
};

/** What the browser says when the document a handle belongs to is gone. */
const LOST_WORLD = /cannot find context with (?:the )?specified id|does not belong to the document|no node with given id|node is detached|belong to the same JavaScript world|execution context (?:was destroyed|is not available)/i;

/** Why an action that changed nothing on the page did nothing, from what it made the page ask its server for. */
export function noEffectNote(pageUrl: string, unmet: Trouble[], asked: boolean): string {
  const own = ownTroubles(pageUrl, unmet);
  if (own) return `Nothing on the page changed, because the site did not answer what this asked for: ${own}. Trying again gets the same; take another route, or say in the answer that the site refused it.`;
  return asked
    ? 'Nothing on the page changed yet. If you expected a result, wait_for it once before trying something else.'
    : 'Nothing on the page changed and no request to the site was seen, so this control most likely did nothing. Unless it does its work out of sight (a Copy button), use another control or route instead of clicking it again.';
}

/** What to tell the model about a page that stays blank or covered, or null when nothing certain can be said. */
export function stuckPageNote(pageUrl: string, seconds: number, unmet: Trouble[], blank: boolean): string | null {
  const own = ownTroubles(pageUrl, unmet);
  const instead = 'use another page or site, or say in the answer that this one does not work.';
  if (own) {
    return `This page did not get what it asked its own server for: ${own}. What that brings is missing, and a blank area or loading layer here will not go away by waiting, reading again or removing it. Reload once at most; then ${instead}`;
  }
  return blank ? `This page has finished loading and has shown nothing more than this for ${seconds} s. If what you need is not here, reading it again or coming back to it will not bring it: ${instead}` : null;
}

/**
 * Runs in the page and must stay self-contained: the choices on screen of a list that is no native select. Lists that
 * leave out the option role (live, Ant Design: the options with the role sit in a box of no height, the ones on screen have no role) are
 * read by their class, and only what the opening brought (`before` holds what was there already; `all` collects that).
 */
function listOptions(el: Element, before: Element[] | null, all: boolean): Element[] {
  const doc = el.ownerDocument;
  const shown = (option: Element) => {
    for (let up: Element | null = option, i = 0; up && i < 4; up = up.parentElement, i++)
      if (up.getBoundingClientRect().height < 2 && (i === 0 || getComputedStyle(up).overflowY !== 'visible')) return false;
    return true;
  };
  const named = () => Array.from(doc.querySelectorAll('[aria-selected], [class*="option" i], [class*="item" i], li')).filter(shown);
  if (all) return named();
  const ids = `${el.getAttribute('aria-controls') ?? ''} ${el.getAttribute('aria-owns') ?? ''}`.split(/\s+/).filter(Boolean);
  const scopes = ids.map(id => doc.getElementById(id)).filter(scope => scope !== null);
  // A listbox given itself holds its own options.
  if (scopes.length === 0 && el.querySelector('[role="option"]')) scopes.push(el as HTMLElement);
  const options = (scopes.length ? scopes : [doc]).flatMap(scope => Array.from(scope.querySelectorAll('[role="option"]'))).filter(shown);
  if (options.length > 0 || !before) return options;
  const old = new Set(before);
  return named().filter(option => !old.has(option) && (option.textContent ?? '').trim().length <= 80);
}

/** How much longer a page that still shows it is loading is waited for, once per address. */
const LOADING_WAIT_MS = 5000;

/**
 * Runs in the page and must stay self-contained: whether something on screen says it is still loading (a busy area, an
 * indeterminate progress bar, an endlessly animated spinner or skeleton), and, for a page with almost no controls,
 * how much text it has.
 */
export function loadingSigns(sparse: boolean): { spinner: boolean; chars: number } {
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    return el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true;
  };
  const endless = (el: Element) =>
    [
      getComputedStyle(el),
      getComputedStyle(el, '::before'),
      getComputedStyle(el, '::after'),
      ...Array.from(el.children).slice(0, 5).map(child => getComputedStyle(child)),
    ].some(style => style.animationName !== 'none' && style.animationIterationCount.includes('infinite'));
  const any = (selector: string, test: (el: Element) => boolean) => Array.from(document.querySelectorAll(selector)).slice(0, 50).some(test);
  // "Loading..." as a line of its own where a list will be, on a page whose menus and filters are already there: each one
  // cost the agent a step of wait_for (live, four in one job search).
  const saysLoading = () => {
    const words = /^(?:loading|please wait|cargando|carregando|chargement|laden|wird geladen|caricamento|загрузка|読み込み中|加载中|載入中)[\s.…]*$/i;
    const walker = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT);
    for (let i = 0; i < 6000 && walker.nextNode(); i++) {
      const value = walker.currentNode.nodeValue ?? '';
      if (value.length < 40 && words.test(value.trim()) && walker.currentNode.parentElement && shown(walker.currentNode.parentElement)) return true;
    }
    return false;
  };
  const text = sparse ? (document.body?.innerText ?? '').trim() : '';
  const spinner =
    any('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow]), progress:not([value])', shown) ||
    any(
      '[class*="spinner" i], [class*="loading" i], [class*="loader" i], [class*="skeleton" i], [class*="shimmer" i]',
      // A spinner or skeleton holds no words of its own: a button with a shimmer effect is not one.
      el => !(el.textContent ?? '').replace(/loading|please wait|[.…\s]/gi, '') && shown(el) && endless(el),
    ) ||
    (sparse && text.length < 200 && /^\s*(loading|please wait)\b/im.test(text)) ||
    saysLoading();
  return { spinner, chars: text.length };
}

/**
 * Re-reads a sparse page (see SPARSE_READ_ELEMENTS) while it is likely still rendering: after a navigation, or while its
 * document loads. Stops as soon as controls appear, or once the document has loaded and re-reads found no more
 * elements (a page that really is that sparse costs one or two intervals), and never waits longer than maxWaitMs.
 */
export async function settleSparseRead<T extends { selectorMap: Map<number, unknown> }>(
  first: T,
  read: () => Promise<T | null>,
  documentLoading: () => Promise<boolean>,
  { justNavigated, maxWaitMs = 3000, intervalMs = 400 }: { justNavigated: boolean; maxWaitMs?: number; intervalMs?: number },
): Promise<T> {
  let state = first;
  if (state.selectorMap.size > SPARSE_READ_ELEMENTS || (!justNavigated && !(await documentLoading()))) return state;
  const deadline = Date.now() + maxWaitMs;
  let quiet = 0;
  while (Date.now() + intervalMs < deadline) {
    await sleep(intervalMs);
    const next = await read();
    // A failed re-read (the page moved on, a dialog opened) keeps the read already made; the next read starts over.
    if (!next) break;
    const grew = next.selectorMap.size > state.selectorMap.size;
    state = next;
    if (state.selectorMap.size > SPARSE_READ_ELEMENTS) break;
    quiet = grew ? 0 : quiet + 1;
    // No controls at all is rarer on a real page than a few, so it gets one more re-read.
    if (quiet >= (state.selectorMap.size === 0 ? 2 : 1) && !(await documentLoading())) break;
  }
  return state;
}

export function getAdaptiveDomRetryDelayMs(attempt: number): number {
  return Math.min(750, Math.max(250, attempt * 250));
}

export function build_initial_state(tabId?: number, url?: string, title?: string): PageState {
  return {
    elementTree: new DOMElementNode({
      tagName: 'root',
      isVisible: true,
      parent: null,
      xpath: '',
      attributes: {},
      children: [],
    }),
    selectorMap: new Map(),
    tabId: tabId || 0,
    url: url || '',
    title: title || '',
    screenshot: null,
    scrollY: 0,
    scrollHeight: 0,
    visualViewportHeight: 0,
  };
}

export default class Page {
  private _tabId: number;
  private _browser: Browser | null = null;
  private _puppeteerPage: PuppeteerPage | null = null;
  private _config: BrowserContextConfig;
  private _state: PageState;
  private _validWebPage = false;
  private _cachedState: PageState | null = null;
  /** Bumped by every invalidation: a read started under an older generation is never cached or joined. */
  private _generation = 0;
  private _pendingState: { generation: number; useVision: boolean; promise: Promise<PageState> } | null = null;
  /** URL of the last successful read; a read at a different URL waits for the page to load first. */
  private _lastReadUrl: string | null = null;
  /** URL whose sparse read was already waited on while its document loaded. */
  private _settledUrl: string | null = null;
  /** A JavaScript dialog left open for the agent to answer. */
  private _pendingDialog: Dialog | null = null;
  /** True while navigateTo/goBack/goForward/refreshPage run, so their own beforeunload prompt is accepted. */
  private _agentNavigating = false;
  /** The page's element count and since when it has held; null once anything may have changed the page. */
  /** One change watcher per frame, set as the last read began; null when some frame could not be watched. */
  private _watches: Promise<JSHandle<ChangeWatch>[] | null> | null = null;
  private _still: { count: number; since: number } | null = null;
  /** An attach under way: a second one would find the tab "already attached" and take the first one's session away. */
  private _attaching: Promise<boolean> | null = null;
  /** Document requests of this tab are held for the firewall. */
  private _firewallOn = false;
  /** A denied address the agent's last action or navigation tried to open; the next read reports it, once. */
  private _blockedUrl: string | null = null;
  private _actedAt = 0;
  private _fileChooserOpened = false;
  /** The page asked for a new window or tab (window.open, a target=_blank link or form) since the last gesture began. */
  private _windowOpened = false;
  /** The file input of the last chooser the page opened (intercepted), for uploadFile. */
  private _fileChooserNode: number | null = null;
  /** What this tab asked the network for, so sniff_api can show the site's own data endpoints. */
  private readonly _network = new NetworkLog();
  /** Since when each address has been seen blank or behind an unnamed layer. */
  private readonly _stuckSince = new Map<string, number>();
  /** What the next screenshot shows and labels; set by view_screenshot and used once. */
  private _screenshotOptions: ScreenshotOptions | null = null;
  private _browserAdapter: IBrowserAdapter;
  private _storageProvider: IStorageProvider;

  constructor(
    tabId: number,
    url: string,
    title: string,
    config: Partial<BrowserContextConfig> = {},
    browserAdapter?: IBrowserAdapter,
    storageProvider?: IStorageProvider
  ) {
    this._tabId = tabId;
    this._config = { ...DEFAULT_BROWSER_CONTEXT_CONFIG, ...config };
    this._state = build_initial_state(tabId, url, title);
    this._browserAdapter = browserAdapter || new ChromeBrowserAdapter();
    this._storageProvider = storageProvider || new ChromeStorageProvider();
    // chrome://newtab/, chrome://newtab/extensions, https://chromewebstore.google.com/ are not valid web pages, can't be attached
    const lowerCaseUrl = url.trim().toLowerCase();
    this._validWebPage =
      (tabId &&
        lowerCaseUrl &&
        lowerCaseUrl.startsWith('http') &&
        !lowerCaseUrl.startsWith('https://chromewebstore.google.com')) ||
      false;
  }

  get tabId(): number {
    return this._tabId;
  }

  get validWebPage(): boolean {
    return this._validWebPage;
  }

  get attached(): boolean {
    return this._validWebPage && this._puppeteerPage !== null;
  }

  /**
   * Re-evaluate whether this page is a valid web page based on a new URL.
   * Safe to call at any time; only promotes false→true, never demotes.
   */
  refreshValidWebPage(url: string): void {
    if (!url) return;
    const lower = url.trim().toLowerCase();
    if (lower.startsWith('http') && !lower.startsWith('https://chromewebstore.google.com')) {
      this._validWebPage = true;
    }
  }

  updateUrl(url: string): void {
    if (!url) return;
    const previousUrl = this._state.url;
    // Replaced, not mutated: the old object may be a state the agent is still comparing against.
    this._state = { ...this._state, url };
    this.refreshValidWebPage(url);

    // ── SPA Cache Invalidation ────────────────────────────────────────────────
    // When a SPA performs a client-side navigation (pushState / replaceState),
    // chrome.webNavigation.onHistoryStateUpdated fires and calls updateUrl().
    // The old _cachedState holds element indices from the PREVIOUS view — any
    // LLM action referencing those indices will fail with
    // "Element with index X does not exist".
    // Clearing the cache here forces a fresh DOM extraction on the next getState()
    // call, ensuring indices always match the currently rendered view.
    if (previousUrl && previousUrl !== url) {
      logger.info(`[SPA Nav] URL changed ${previousUrl} → ${url} — invalidating DOM cache`);
      this.invalidateCache();
    }
    // ─────────────────────────────────────────────────────────────────────────
  }

  /**
   * Re-checks the live tab URL and promotes _validWebPage if the tab has
   * navigated to a real page since construction. Called at the start of
   * getState() so we never return an empty state just because the Page was
   * constructed from a newtab URL.
   * Also tries to attach puppeteer so click/input actions work immediately.
   */
  private async _revalidateFromTab(): Promise<void> {
    if (this._validWebPage) return; // already valid, nothing to do
    try {
      const tab = await this._browserAdapter.getTab(this._tabId);
      this.refreshValidWebPage(tab.url ?? '');
      if (this._validWebPage) {
        // Update the cached state URL/title now that we know the real URL
        this._state = { ...this._state, url: tab.url ?? '', title: tab.title ?? '' };
        logger.info('Page re-validated from tab', this._tabId, tab.url);
        // Attempt puppeteer attachment so click/input actions can work.
        // Failure is non-fatal; DOM reads via chrome.scripting will still work.
        if (!this._puppeteerPage) {
          await this.attachPuppeteer().catch(err =>
            logger.warning('Re-validation puppeteer attach failed (non-fatal):', err),
          );
        }
      }
    } catch {
      // Tab may have been closed; leave _validWebPage as-is
    }
  }

  async attachPuppeteer(): Promise<boolean> {
    if (!this._validWebPage) {
      return false;
    }
    if (this._puppeteerPage) {
      return true;
    }
    this._attaching ??= this._attach().finally(() => {
      this._attaching = null;
    });
    return this._attaching;
  }

  private async _attach(): Promise<boolean> {
    logger.info('attaching puppeteer', this._tabId);
    const connectTab = async () =>
      connect({
        transport: await ExtensionTransport.connectTab(this._tabId),
        defaultViewport: null,
        protocol: 'cdp' as ProtocolType,
        protocolTimeout: PAGE_ANSWER_MS,
      });
    let browser: Browser;
    try {
      browser = await connectTab();
    } catch (error) {
      // A session left behind by an earlier service worker blocks a new attach: release it once and retry.
      if (!/already attached/i.test(error instanceof Error ? error.message : String(error))) throw error;
      await this._browserAdapter.detachDebugger({ tabId: this._tabId }).catch(() => undefined);
      browser = await connectTab();
    }
    const [page] = await browser.pages();
    this._browser = browser;
    this._puppeteerPage = page;

    try {
      const client = (page.mainFrame() as unknown as { client: CDPSession }).client;
      // Focus and :focus behave as in a focused window even while the user works in another one.
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      // A native file picker would block the tab; the agent is told about the chooser instead.
      await client.send('Page.setInterceptFileChooserDialog', { enabled: true });
      client.on('Page.windowOpen', () => {
        this._windowOpened = true;
      });
      client.on('Page.fileChooserOpened', event => {
        this._fileChooserOpened = true;
        this._fileChooserNode = event.backendNodeId ?? null;
      });
      this._recordNetwork(client);
      client.on('Fetch.requestPaused', event => this._onDocumentRequest(client, event));
      await this._applyFirewall();
    } catch (error) {
      logger.warning('Could not configure the page session:', error);
    }

    // Dialogs stay open for the agent to answer (handle_dialog); the page state shows them.
    page.on('dialog', dialog => {
      if (dialog.type() === 'beforeunload' && this._agentNavigating) {
        void dialog.accept().catch(() => undefined);
        return;
      }
      logger.info(`JavaScript ${dialog.type()} dialog opened: "${dialog.message().slice(0, 200)}"`);
      this._pendingDialog = dialog;
      this.invalidateCache();
    });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      this._pendingDialog = null;
      this._still = null;
    });

    return true;
  }

  /** Attaches on first use; throws when this tab cannot be controlled. */
  public async ensurePuppeteerConnected(): Promise<void> {
    if (this._puppeteerPage) {
      return;
    }
    if (!this._validWebPage) {
      throw new Error(`Cannot control this tab (${this._state.url || 'no page loaded'}): only web pages can be automated`);
    }
    try {
      await this.attachPuppeteer();
    } catch (error) {
      throw new Error(explainAttachFailure(error instanceof Error ? error.message : String(error)));
    }
  }

  /** Forgets the debugger session (closed by the browser or the user); the next use attaches again. */
  markDetached(): void {
    const browser = this._browser;
    if (browser) void Promise.resolve().then(() => browser.disconnect()).catch(() => undefined);
    this._browser = null;
    this._puppeteerPage = null;
    this._pendingState = null;
    this._lastReadUrl = null;
    this._pendingDialog = null;
    this._firewallOn = false;
    this.invalidateCache();
  }

  /** Settings that changed after this page was opened, the firewall's lists above all. */
  updateConfig(config: Partial<BrowserContextConfig>): void {
    this._config = { ...this._config, ...config };
    if (this._puppeteerPage) void this._applyFirewall();
  }

  private _allowed(url: string): boolean {
    return isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls);
  }

  private get _hasFirewall(): boolean {
    return this._config.allowedUrls.length > 0 || this._config.deniedUrls.length > 0;
  }

  /**
   * With a firewall set, every document request of this tab is held until it is checked, so a denied page is stopped
   * before its request leaves, whatever caused it: an address, a redirect, a link, a form, a script. The check each read
   * makes stays: it covers what asks the network for nothing (the back/forward cache, an address changed in place).
   */
  private async _applyFirewall(): Promise<void> {
    const on = this._hasFirewall;
    if (on === this._firewallOn) return;
    this._firewallOn = on;
    try {
      if (on) await this._pageClient().send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
      else await this._pageClient().send('Fetch.disable');
    } catch (error) {
      this._firewallOn = !on;
      logger.warning(`Could not ${on ? 'hold' : 'release'} document requests for the firewall:`, error);
    }
  }

  /** Lets a held document request go on, or cancels it when it would take the tab to a denied address. */
  private _onDocumentRequest(client: CDPSession, event: { requestId: string; frameId: string; request: { url: string } }): void {
    const { requestId, frameId, request } = event;
    const main = (this._puppeteerPage?.mainFrame() as unknown as { _id: string } | undefined)?._id;
    // Frames inside an allowed page load as they always have: the lists are about where the tab goes.
    if (frameId !== main || this._allowed(request.url)) {
      void client.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }
    logger.warning(`Firewall: stopped a navigation to ${request.url}`);
    // A page that keeps trying on its own is only stopped; what the agent caused is told to it.
    if (this._agentNavigating || Date.now() - this._actedAt < ACTED_MS) this._blockedUrl = request.url;
    // "Aborted" leaves the tab on the page it is on; any other reason would replace it with an error page.
    void client.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined);
  }

  private _throwIfBlocked(): void {
    const url = this._blockedUrl;
    this._blockedUrl = null;
    if (url) throw new URLNotAllowedError(`URL: ${url} is not allowed`);
  }

  async detachPuppeteer(): Promise<void> {
    const browser = this._browser;
    if (browser) await Promise.resolve().then(() => browser.disconnect()).catch(() => undefined);
    this._browser = null;
    this.markDetached();
    this._state = build_initial_state(this._tabId, this._state.url, this._state.title);
  }

  /**
   * Records every request of this tab from the session that is already attached. Bodies are pulled only for JSON
   * responses and only while the per-tab budget lasts, because each one is a CDP round trip.
   */
  private _recordNetwork(client: CDPSession): void {
    void client.send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000 }).catch(() => undefined);
    client.on('Network.requestWillBeSent', event =>
{
      const main = (this._puppeteerPage?.mainFrame() as unknown as { _id: string } | undefined)?._id;
      if (event.type === 'Document' && event.frameId === main && !event.redirectResponse) this._network.newDocument();
      this._network.started(event.requestId, event.request?.method ?? 'GET', event.request?.url ?? '', event.type);
    });
    client.on('Network.responseReceived', event =>
      this._network.responded(event.requestId, event.response?.status ?? 0, event.response?.mimeType ?? ''),
    );
    client.on('Network.loadingFailed', event => this._network.failed(event.requestId, event.canceled));
    client.on('Network.loadingFinished', event => {
      const done = this._network.finished(event.requestId, event.encodedDataLength ?? 0);
      if (!done?.wantsBody) return;
      void client
        .send('Network.getResponseBody', { requestId: event.requestId })
        .then(({ body, base64Encoded }) => this._network.sampled(done.record, base64Encoded ? atob(body) : body))
        // The buffer evicts a body as soon as the page is busy; a record without a sample is still an endpoint.
        .catch(() => undefined);
    });
  }

  /** Why an action begun at `since` changed nothing, as `noEffectNote` words it. */
  noEffect(since: number): string {
    return noEffectNote(this.url(), this._network.unmet().filter(trouble => trouble.at >= since), this._network.askedSince(since));
  }

  /** Every request this tab made, newest last. */
  networkRecords(): NetRecord[] {
    return this._network.all();
  }

  /**
   * What the next screenshot shows: a part of the viewport instead of all of it, and whether the interactive elements
   * in it are labelled. Used by the next read and then forgotten, so one call changes one image.
   */
  setScreenshotOptions(options: ScreenshotOptions | null): void {
    this._screenshotOptions = options;
  }

  /**
   * Evaluates one JavaScript expression in the page and returns its value as text. The expression goes through
   * Runtime.evaluate, so a page whose CSP forbids eval still runs it; the value is then shaped by a function called
   * on the handle, so DOM nodes come back named rather than empty. The caller decides what may be evaluated.
   */
  async evaluateExpression(expression: string, maxChars: number): Promise<string> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) throw new Error('Puppeteer is not connected');
    this._actedAt = Date.now();
    const handle = await this._puppeteerPage.evaluateHandle(expression);
    try {
      return await handle.evaluate(serializeForModel, maxChars);
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  /** Runs a self-contained function in the page with a longer limit than PAGE_ANSWER_MS, for work that waits on the network. */
  private async _evaluateFor<A extends unknown[], T>(ms: number, run: (...args: A) => Promise<T>, ...args: A): Promise<T> {
    const { result, exceptionDetails } = await this._pageClient().send(
      'Runtime.evaluate',
      { expression: `(${run})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true },
      { timeout: ms },
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text);
    return result.value as T;
  }

  /**
   * Requests an address from inside the page, so the site's own cookies, origin and headers apply — an endpoint the
   * page itself called answers this exactly as it answered the page. The caller checks the address first.
   */
  async fetchInPage(url: string, maxChars: number): Promise<{ status: number; type: string; body: string; truncated: boolean }> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) throw new Error('Puppeteer is not connected');
    return this._evaluateFor(
      25_000,
      async (address: string, cap: number) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
          const response = await fetch(address, {
            credentials: 'include',
            headers: { accept: 'application/json, text/plain, */*' },
            signal: controller.signal,
          });
          const text = await response.text();
          return {
            status: response.status,
            type: (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(),
            body: text.slice(0, cap),
            truncated: text.length > cap,
          };
        } finally {
          clearTimeout(timer);
        }
      },
      url,
      maxChars,
    );
  }

  /**
   * A file's bytes, requested from inside the page so the session that was allowed to download it is the one that
   * asks. base64 because that is what survives the CDP round trip. The caller checks the address first.
   */
  async fetchBytesInPage(url: string, maxBytes: number): Promise<{ status: number; type: string; base64: string; bytes: number }> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) throw new Error('Puppeteer is not connected');
    return this._evaluateFor(
      65_000,
      async (address: string, cap: number) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60_000);
        try {
          const response = await fetch(address, { credentials: 'include', signal: controller.signal });
          const buffer = new Uint8Array(await response.arrayBuffer());
          const kept = buffer.subarray(0, cap);
          let binary = '';
          for (let i = 0; i < kept.length; i += 8192) binary += String.fromCharCode(...kept.subarray(i, i + 8192));
          return {
            status: response.status,
            type: (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(),
            base64: btoa(binary),
            bytes: buffer.length,
          };
        } finally {
          clearTimeout(timer);
        }
      },
      url,
      maxBytes,
    );
  }

  private _highlightUnreachableAt: string | null = null;
  /** The last network wait ran out with requests still pending. */
  private _networkBusy = false;
  /** An address that kept its spinner past the extra wait: not waited for again. */
  private _stuckLoadingUrl: string | null = null;

  async removeHighlight(): Promise<void> {
    // A script injected while a JavaScript dialog is open blocks until the dialog closes.
    // Skipped for a page that refused scripting once (it keeps refusing), and never allowed to hold a step for long.
    if (this._validWebPage && !this._pendingDialog && this._highlightUnreachableAt !== this.url()) {
      const ok = await Promise.race([_removeHighlights(this._tabId, this._browserAdapter), sleep(1500).then(() => true)]);
      if (!ok) this._highlightUnreachableAt = this.url();
    }
  }

  /** The page's interactive elements and text, from the accessibility tree of every frame. */
  async getClickableElements(showHighlightElements: boolean, shot?: ScreenshotOptions | null): Promise<DOMState | null> {
    if (!this._validWebPage) {
      return null;
    }
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }
    const state = pruneAXTree(await getAXTreeState(this._puppeteerPage));
    if (showHighlightElements) {
      await this._drawHighlightsFromCoords(state, shot);
    }
    return state;
  }

  /**
   * Draw highlight overlays for all interactive elements in a DOMState using their
   * stored pageCoordinates. Works for both AXTree-derived and DOMSnapshot-derived states.
   */
  private async _drawHighlightsFromCoords(state: DOMState, shot?: ScreenshotOptions | null): Promise<void> {
    // The window's own scroll: the boxes are measured in it, whatever panel of the page scrolls.
    const scrollY = shot?.clip ? await this._puppeteerPage?.evaluate(() => window.scrollY) : 0;
    const rects = highlightRects(state.selectorMap, shot && { ...shot, scrollY });
    if (rects.length > 0) {
      await drawHighlightOverlaysViaCoordinates(this._tabId, rects, this._browserAdapter);
    }
  }

  /** Whether the main document is still loading; a page that cannot answer (mid-navigation) counts as loading. */
  private async _documentLoading(): Promise<boolean> {
    const page = this._puppeteerPage;
    if (!page) return false;
    return withTimeout(page.evaluate(() => document.readyState !== 'complete'), 500, 'ready state').catch(() => true);
  }

  /** For how long the element count of every frame has held, as far as the probes saw; 0 when it just changed. */
  private async _heldStillMs(page: PuppeteerPage): Promise<number> {
    const counts = await Promise.all(
      answeringFrames(page).map(frame =>
        Promise.race([
          frame.evaluate(() => document.getElementsByTagName('*').length).catch(() => 0),
          // A frame blocked by a dialog or busy script must not hold up the read.
          new Promise<number>(resolve => setTimeout(() => resolve(0), 300)),
        ]),
      ),
    );
    const count = counts.reduce((sum, value) => sum + value, 0);
    if (count > 0 && this._still?.count === count) return Date.now() - this._still.since;
    this._still = { count, since: Date.now() };
    return 0;
  }

  private _watchForChanges(): void {
    const page = this._puppeteerPage;
    const old = this._watches;
    void old?.then(handles => handles?.forEach(handle => void handle.dispose().catch(() => undefined)));
    this._watches = page
      ? withTimeout((async () => Promise.all(answeringFrames(page).map(frame => frame.evaluateHandle(watchChanges))))(), 500, 'change watch').catch(() => null)
      : null;
  }

  /** What became of the page since its last read, without reading it. Anything uncertain counts as changed. */
  async sinceRead(actedAt: number): Promise<SinceRead> {
    const page = this._puppeteerPage;
    const watches = await this._watches;
    if (!page || !watches || this._pendingDialog || watches.length !== answeringFrames(page).length) return 'changed';
    const changed = await withTimeout(Promise.all(watches.map(handle => handle.evaluate(watch => watch.changed()))), 400, 'change check').catch(() => [true]);
    if (changed.includes(true)) return 'changed';
    // Whatever site it goes to: results often come from a search service or an API on another domain.
    return this._network.awaiting(actedAt, url => !isBackgroundRequest(url)) ? 'pending' : 'same';
  }

  /**
   * Waits until the element count of every frame has held for STILL_MS, at most maxWaitMs. A count an earlier read (or the
   * network wait) already saw counts from then: polling a page that does not change costs one probe, not three.
   */
  private async _waitForDomStability(maxWaitMs = 1000, checkIntervalMs = 50): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (this._puppeteerPage && Date.now() < deadline) {
      if ((await this._heldStillMs(this._puppeteerPage)) >= STILL_MS) return;
      await sleep(checkIntervalMs);
    }
  }

  // Get scroll position information for the current page.
  async getScrollInfo(): Promise<[number, number, number]> {
    if (!this._validWebPage) {
      return [0, 0, 0];
    }
    return _getScrollInfo(this._tabId, this._browserAdapter);
  }

  // Get scroll position information for a specific element.
  async getElementScrollInfo(elementNode: DOMElementNode): Promise<[number, number, number]> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }

    const element = await this.locateElement(elementNode);
    if (!element) {
      throw new Error(`Element: ${elementNode} not found`);
    }

    // Find the nearest scrollable ancestor
    const scrollableElement = await this._findNearestScrollableElement(element);
    if (!scrollableElement) {
      throw new Error(`No scrollable ancestor found for element: ${elementNode}`);
    }

    const scrollInfo = await scrollableElement.evaluate(el => {
      return {
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      };
    });

    return [scrollInfo.scrollTop, scrollInfo.clientHeight, scrollInfo.scrollHeight];
  }

  /**
   * Find the nearest scrollable ancestor of the given element
   * @param element The element to start searching from
   * @returns The nearest scrollable ancestor or null if none found
   */
  private async _findNearestScrollableElement(element: ElementHandle): Promise<ElementHandle | null> {
    if (!this._puppeteerPage) return null;
    const found = await element.evaluateHandle((start: Element) => {
      // Up through the slots and hosts of web components too: a parent lookup alone ends at a component's edge, and a list
      // inside one could not be scrolled from its own items.
      const up = (el: Element) => el.assignedSlot ?? el.parentElement ?? ((el.getRootNode() as ShadowRoot).host as Element | undefined) ?? null;
      for (let el: Element | null = start; el; el = up(el)) {
        if (el instanceof HTMLElement && el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
      }
      return document.scrollingElement ?? document.documentElement;
    });
    return found.asElement() as ElementHandle | null;
  }

  /** The last read, or null once anything has invalidated it. */
  getCachedState(): PageState | null {
    return this._cachedState;
  }

  /** The last read if nothing invalidated it and the tab is still on that URL; otherwise a new read. */
  async getCurrentState(useVision = false): Promise<PageState> {
    const cached = this._cachedState;
    if (cached && !this._pendingState && (!useVision || cached.screenshot)) {
      const liveUrl = await this._browserAdapter.getTab(this._tabId).then(
        tab => tab.url ?? '',
        () => cached.url,
      );
      if (liveUrl === cached.url && this._cachedState === cached) return cached;
    }
    return this.getState(useVision);
  }

  invalidateCache(): void {
    this._generation++;
    // Whatever was seen before an action says nothing about the page after it.
    this._still = null;
    this._cachedState = null;
  }

  async getState(useVision = false): Promise<PageState> {
    // One step reads the page several times; on a frozen one each of them waited out the whole cap (88 s a step).
    if (this._frozen) {
      if (!(await this._answers())) return this._unreadableState();
      this._frozen = false;
      // What was started on the frozen page is about that page.
      this._generation++;
    }
    const pending = this._pendingState;
    // A read started before an invalidation may predate the change the caller is waiting for.
    if (pending && pending.generation === this._generation && (pending.useVision || !useVision)) {
      return this._capped(pending.promise);
    }
    const generation = this._generation;
    const entry = { generation, useVision } as { generation: number; useVision: boolean; promise: Promise<PageState> };
    entry.promise = this._readState(useVision)
      .then(state => {
        if (generation === this._generation) this._cachedState = state;
        return state;
      })
      .finally(() => {
        if (this._pendingState === entry) this._pendingState = null;
      });
    this._pendingState = entry;
    return this._capped(entry.promise);
  }

  /** A read ran out its time and the page did not answer the simplest question either: its own script never ends. */
  private _frozen = false;

  /** Whether the page's script answers at all; only silence counts, an error (a navigation under way) is an answer. */
  private async _answers(): Promise<boolean> {
    if (!this._puppeteerPage || this._pendingDialog) return true;
    return withTimeout(this._puppeteerPage.evaluate(() => 1), 1000, 'sign of life').then(
      () => true,
      error => !/timed out/i.test(String(error)),
    );
  }

  private async _unreadableState(): Promise<PageState> {
    const tab = await this._browserAdapter.getTab(this._tabId).catch(() => null);
    return {
      ...build_initial_state(this._tabId, tab?.url ?? this._state.url, tab?.title ?? this._state.title),
      unreadable: true,
      frozen: this._frozen,
    };
  }

  private async _capped(read: Promise<PageState>): Promise<PageState> {
    // A read that will not finish must not hold the step: two reads in run r3 took 221 s and 192 s, and 37 of them
    // took over 10 s (4.79 s a task on average). The read goes on in the background — the next one joins it instead of
    // starting over, under the same cap — and the step is told the page could not be read in time, which the prompt turns into an
    // instruction to wait and read it again rather than into "the page is empty".
    const overdue = Symbol('overdue');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = await Promise.race([
      read,
      new Promise<typeof overdue>(resolve => {
        timer = setTimeout(() => resolve(overdue), READ_STATE_CAP_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (capped !== overdue) return capped;
    // Nothing else awaits the read now, so its failure must not surface as an unhandled rejection.
    read.catch(() => undefined);
    logger.warning(`[getState] Page read still running after ${READ_STATE_CAP_MS}ms; reporting the page as unreadable`);
    this._frozen = !(await this._answers());
    return this._unreadableState();
  }

  private async _readState(useVision: boolean): Promise<PageState> {
    // The tab may have left an initial chrome://newtab/ URL since this Page was constructed.
    await this._revalidateFromTab();
    if (!this._validWebPage) {
      return build_initial_state(this._tabId, this._state.url, this._state.title);
    }

    const dialog = this.pendingDialog;
    if (dialog) {
      // The page's scripts are paused until the dialog is answered; reading the page would only time out.
      const tab = await this._browserAdapter.getTab(this._tabId).catch(() => null);
      return { ...build_initial_state(this._tabId, tab?.url ?? this._state.url, tab?.title ?? this._state.title), dialog };
    }

    const readStartedAt = Date.now();
    this._networkBusy = false;

    // Network idle only after the page moved (a navigation, the first read); otherwise only the DOM must hold still.
    const liveUrl = await this._browserAdapter.getTab(this._tabId).then(
      tab => tab.url ?? '',
      () => '',
    );
    const justNavigated = liveUrl !== this._lastReadUrl;
    if (justNavigated) {
      await this.waitForPageAndFramesLoad();
    }
    await this._waitForDomStability();
    this._watchForChanges();

    const read = async (): Promise<PageState | null> => {
      try {
        return await this._updateState(useVision);
      } catch (error) {
        if (error instanceof URLNotAllowedError) throw error;
        logger.warning(`[getState] Page read failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    };

    // SPAs paint a shell and hydrate later, and frames briefly fail mid-navigation: retry a read with no content at
    // all. A page with text but no controls (a confirmation, an article) is a complete read.
    const MAX_DOM_RETRIES = 3;
    const firstReadStartedAt = Date.now();
    let state = await read();
    const readMs = Date.now() - firstReadStartedAt;
    for (let attempt = 1; attempt < MAX_DOM_RETRIES && !(state && state.elementTree.children.length > 0); attempt++) {
      const retryDelayMs = getAdaptiveDomRetryDelayMs(attempt);
      logger.warning(
        `[getState] Empty DOM on attempt ${attempt}/${MAX_DOM_RETRIES} for ${state?.url ?? this._state.url} — retrying in ${retryDelayMs}ms`,
      );
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      state = await read();
    }
    if (state) {
      // A read with almost no controls right after a navigation, or while the document still loads, is often a page
      // that has not rendered them yet (16 of 57 real-site traces were told of an empty page that filled a moment later).
      // A document that keeps loading is waited for once per URL, so a page that never finishes is not slowed on every read.
      if (state.selectorMap.size <= SPARSE_READ_ELEMENTS) {
        const waitWhileLoading = this._settledUrl !== state.url;
        this._settledUrl = state.url;
        state = await settleSparseRead(
          state,
          async () => {
            if (this._pendingDialog) return null;
            await this._waitForDomStability();
            return read();
          },
          async () => waitWhileLoading && (await this._documentLoading()),
          { justNavigated },
        );
      }
      state = await this._waitWhileLoading(state, read, readStartedAt, readMs);
      await this._noteStuckPage(state);
      this._lastReadUrl = state.url;
      return state;
    }

    // Never serve an older page as the current one: report the live tab with no elements.
    const tab = await this._browserAdapter.getTab(this._tabId).catch(() => null);
    return build_initial_state(this._tabId, tab?.url ?? this._state.url, tab?.title ?? this._state.title);
  }

  /**
   * A page read while it still shows a spinner, or while it is nearly empty with requests running, is waited for a
   * little longer and read again. One that never finishes is waited for once per address, and the list says so.
   */
  private async _waitWhileLoading(first: PageState, read: () => Promise<PageState | null>, startedAt: number, readMs: number): Promise<PageState> {
    const page = this._puppeteerPage;
    if (!page) return first;
    let state = first;
    const loading = async () => {
      if (this._pendingDialog) return false;
      const sparse = state.selectorMap.size <= SPARSE_READ_ELEMENTS;
      const signs = await withTimeout(page.evaluate(loadingSigns, sparse), 500, 'loading signs').catch(() => null);
      if (!signs) return false;
      return signs.spinner || (sparse && signs.chars < 200 && (this._networkBusy || (await this._documentLoading())));
    };
    if (!(await loading())) {
      if (this._stuckLoadingUrl === state.url) this._stuckLoadingUrl = null;
      return state;
    }
    if (this._stuckLoadingUrl !== state.url) {
      // Within the read's own cap, with room left to read the page again. A page that is still loading then keeps the
      // read already made: reading it again could cross the cap and leave the agent with nothing.
      const deadline = Math.min(Date.now() + LOADING_WAIT_MS, startedAt + READ_STATE_CAP_MS - Math.max(2000, readMs + 1500));
      let cleared = false;
      while (!cleared && Date.now() < deadline) {
        await sleep(400);
        cleared = !(await loading());
      }
      if (cleared) {
        await this._waitForDomStability();
        state = (await read()) ?? state;
        if (!(await loading())) return state;
      }
      this._stuckLoadingUrl = state.url;
    }
    const note = 'This page was still loading when it was read: what is listed may be incomplete. Use wait_for before concluding something is missing.';
    state.elementTree.children.unshift(new DOMTextNode(note, true, state.elementTree));
    return state;
  }

  /**
   * Says why a page that stays blank, or stays behind a loading layer, is not going to change. Live runs were told nothing
   * and spent 45 steps removing an overlay whose request was never answered, and 26 going back and forth to an empty app.
   * Only for such a page: ordinary ones have failed requests that mean nothing.
   */
  private async _noteStuckPage(state: PageState): Promise<void> {
    const page = this._puppeteerPage;
    if (!page || this._pendingDialog || !/^https?:/i.test(state.url)) return;
    const elements = [...state.selectorMap.values()];
    const layered = elements.length >= 5 && elements.filter(element => element.attributes.covered === 'another layer').length * 2 > elements.length;
    // A page to fill in or press is not blank, however short.
    const bare =
      elements.length <= BARE_PAGE_LINKS &&
      !elements.some(element => ['input', 'textarea', 'select', 'button'].includes(element.tagName?.toLowerCase() ?? '')) &&
      (await withTimeout(page.evaluate(() => (document.body?.innerText ?? '').trim().length), 500, 'text length').catch(() => Infinity)) < BARE_PAGE_CHARS;
    if (!layered && !bare && this._stuckLoadingUrl !== state.url) {
      this._stuckSince.delete(state.url);
      return;
    }
    // Counted from this visit: a page left and opened again has not been stuck all the while.
    if (this._lastReadUrl !== state.url) this._stuckSince.delete(state.url);
    const since = this._stuckSince.get(state.url) ?? Date.now();
    this._stuckSince.set(state.url, since);
    if (this._stuckSince.size > 50) this._stuckSince.delete(this._stuckSince.keys().next().value as string);
    const seconds = Math.round((Date.now() - since) / 1000);
    if (seconds < STUCK_AFTER_S) return;
    const note = stuckPageNote(state.url, seconds, this._network.unmet(), bare && !(await this._documentLoading()));
    if (!note) return;
    logger.info(`stuck page: ${note}`);
    state.elementTree.children.unshift(new DOMTextNode(note, true, state.elementTree));
  }

  async _updateState(useVision = false): Promise<PageState> {
    try {
      this._throwIfBlocked();
      // chrome.tabs.get is the authoritative URL/title: puppeteer can report about:blank mid-navigation.
      let url: string;
      let title: string;
      try {
        const tab = await this._browserAdapter.getTab(this._tabId);
        url = tab.url || this._puppeteerPage?.url() || '';
        title = tab.title || (await this._puppeteerPage?.title()) || '';
      } catch {
        url = this._puppeteerPage?.url() || '';
        title = (await this._puppeteerPage?.title()) || '';
      }
      // Checked on every read, so redirects, tab switches and pages opened by clicks cannot slip past the firewall.
      if (url && !isNewTabPage(url) && !isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
        await this._puppeteerPage?.goto(this._config.homePageUrl || 'about:blank').catch(() => undefined);
        throw new URLNotAllowedError(`URL: ${url} is not allowed`);
      }

      await this.removeHighlight();
      // One call of view_screenshot shapes one image; a read that takes no screenshot leaves the request for the next.
      const shot = useVision ? this._screenshotOptions : null;
      if (useVision) this._screenshotOptions = null;
      const displayHighlights = (this._config.displayHighlights || useVision) && shot?.annotate !== false;
      const content = await this.getClickableElements(displayHighlights, shot);
      if (!content) {
        throw new Error('Failed to get clickable elements');
      }

      // Take screenshot if needed
      const screenshot = useVision ? await withTimeout(this.takeScreenshot(false, shot?.clip), SCREENSHOT_CAP_MS, 'screenshot').catch(() => null) : null;
      const [scrollY, visualViewportHeight, scrollHeight] = await this.getScrollInfo();

      // A new object per read: states handed out earlier are never mutated.
      this._state = {
        elementTree: content.elementTree,
        selectorMap: content.selectorMap,
        unreadable: content.unreadable,
        tabId: this._tabId,
        url,
        title,
        screenshot,
        scrollY,
        visualViewportHeight,
        scrollHeight,
      };

      // ── DOM → LLM COMPLETE LOG ───────────────────────────────────────────
      // Full structured dump of every interactive element sent to the LLM.
      // Open the background service worker DevTools to see this output.
      // NO elements are trimmed — the agent sees exactly what is logged here.
      if (this._config.logDOMSnapshot) {
        const elementCount = this._state.selectorMap.size;
        const logTime = new Date().toISOString();
        const divider = '─'.repeat(60);

        if (elementCount === 0) {
          console.warn(
            `\n╔══ [DOM→LLM] EMPTY PAGE ════════════════════════════════════╗\n` +
            `║ ⚠  EMPTY selector map — LLM sees NO interactive elements!\n` +
            `║ tab=${this._tabId}  url=${this._state.url}\n` +
            `║ time=${logTime}\n` +
            `╚════════════════════════════════════════════════════════════╝`,
          );
        } else {
          // Build per-element lines — ALL elements, no cap
          const allEntries = Array.from(this._state.selectorMap.entries());
          const lines = allEntries.map(([idx, el]) => {
            const tag         = el.tagName || '?';
            const text        = el.getAllTextTillNextClickableElement(3)?.trim() || '';
            const role        = el.attributes?.['role']          || '';
            const label       = el.attributes?.['aria-label']    || '';
            const href        = el.attributes?.['href']          || '';
            const ariasel     = el.attributes?.['aria-selected'] || '';
            const placeholder = el.attributes?.['placeholder']   || '';
            const eltype      = el.attributes?.['type']          || '';
            const name        = el.attributes?.['name']          || '';
            const elid        = el.attributes?.['id']            || '';
            const isNew       = (el as unknown as { isNew?: boolean }).isNew ? ' NEW' : '';

            const extras = [
              role        && `role=${role}`,
              label       && `aria="${label}"`,
              href        && `href=${href.slice(0, 60)}`,
              ariasel     && `aria-selected=${ariasel}`,
              placeholder && `placeholder="${placeholder}"`,
              eltype      && `type=${eltype}`,
              name        && `name="${name}"`,
              elid        && `id="${elid}"`,
            ].filter(Boolean).join(' | ');

            const textPart   = text   ? ` "${text}"`  : '';
            const extrasPart = extras ? `\n       ${extras}` : '';
            return `  [${idx}]${isNew} <${tag}>${textPart}${extrasPart}`;
          });

          // Tag-type frequency summary
          const tagCounts: Record<string, number> = {};
          for (const [, el] of allEntries) {
            const t = el.tagName || 'unknown';
            tagCounts[t] = (tagCounts[t] || 0) + 1;
          }
          const tagSummary = Object.entries(tagCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([t, n]) => `${t}x${n}`)
            .join('  ');

          console.log(
            `\n[DOM→LLM] ` + divider + `\n` +
            `  tab     : ${this._tabId}\n` +
            `  url     : ${this._state.url}\n` +
            `  time    : ${logTime}\n` +
            `  scroll  : scrollY=${this._state.scrollY}px  bodyH=${this._state.scrollHeight}px  vpH=${Math.round(this._state.visualViewportHeight)}px\n` +
            `  elements: ${elementCount} total  [${tagSummary}]\n` +
            divider + `\n` +
            `${lines.join('\n')}\n` +
            divider,
          );
        }
      }
      // ────────────────────────────────────────────────────────────────────


      return this._state;
    } catch (error) {
      // getState retries, then reports the live tab with no elements; it never serves an older read.
      logger.warning('Failed to update state:', error);
      throw error;
    }
  }

  async takeScreenshot(fullPage = false, region?: ScreenshotOptions['clip']): Promise<string | null> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer page is not connected');
    }

    try {
      // First disable animations/transitions
      await this._puppeteerPage.evaluate(() => {
        // The agent's own presence overlay hides itself while this is set, so the models see the page, not the cursor.
        document.documentElement.setAttribute('data-webgenie-capture', '1');
        const styleId = 'puppeteer-disable-animations';
        if (!document.getElementById(styleId)) {
          const style = document.createElement('style');
          style.id = styleId;
          style.textContent = `
            *, *::before, *::after {
              animation: none !important;
              transition: none !important;
            }
          `;
          document.head.appendChild(style);
        }
      });

      await this._inEveryFrame(frame => frame.evaluate(maskSecretFields, SECRET_AUTOCOMPLETE.source, SECRET_LABEL.source));

      // At most 1280 px wide: a full window on a scaled display is over 2000 px, and those uploads made image calls hang
      // past their limits (run E). Gemini reads a screen at this size just as well.
      const view = await this._puppeteerPage.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
      const clip = clampClip(region, view);
      const scale = Math.min(1, 1280 / Math.max(1, clip.width * view.dpr));
      const screenshot = await this._puppeteerPage.screenshot({
        encoding: 'base64',
        type: 'jpeg',
        quality: 60,
        optimizeForSpeed: true,
        ...(fullPage ? { fullPage: true } : { clip: { ...clip, scale } }),
      });

      return screenshot as string;
    } catch (error) {
      logger.error('Failed to take screenshot:', error);
      throw error;
    } finally {
      // A capture that failed must still give the page its fields, animations and overlay back.
      await this._inEveryFrame(frame => frame.evaluate(unmaskSecretFields));
      const restored = this._puppeteerPage?.evaluate(() => {
        document.documentElement.removeAttribute('data-webgenie-capture');
        document.getElementById('puppeteer-disable-animations')?.remove();
      });
      if (restored) await withTimeout(restored, 1000, 'restore').catch(() => undefined);
    }
  }

  /** Runs something in every frame, cross-site ones included; a frame that will not answer is not waited for. */
  private async _inEveryFrame(run: (frame: ReturnType<PuppeteerPage['frames']>[number]) => Promise<unknown>): Promise<void> {
    // A frame with no address yet (lazy, still loading) never answers, and holds nothing to hide.
    const frames = (this._puppeteerPage?.frames?.() ?? []).filter(frame => !frame.detached && frame.url());
    await Promise.all(frames.map(frame => withTimeout(run(frame), 1000, 'frame').catch(() => undefined)));
  }

  url(): string {
    // Note: this._puppeteerPage.url() can return 'about:blank' or an intermediate URL
    // during frame initialization after attach, even when the tab is on Gmail/Calendar.
    // Always prefer _state.url which is populated from chrome.tabs.get (authoritative).
    // Fall back to puppeteer only if state URL is empty.
    if (this._state.url && !isNewTabPage(this._state.url) && !this._state.url.startsWith('chrome://')) {
      return this._state.url;
    }
    if (this._puppeteerPage) {
      const puppeteerUrl = this._puppeteerPage.url();
      if (puppeteerUrl && !isNewTabPage(puppeteerUrl) && !puppeteerUrl.startsWith('chrome://')) {
        return puppeteerUrl;
      }
    }
    return this._state.url;
  }

  async title(): Promise<string> {
    if (this._puppeteerPage) {
      return await this._puppeteerPage.title();
    }
    return this._state.title;
  }

  async navigateTo(url: string): Promise<void> {
    if (!isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
      throw new URLNotAllowedError(`URL: ${url} is not allowed`);
    }
    await this._navigate(page => page.goto(url, NAVIGATION_OPTIONS), `navigate to ${url}`);
  }

  async refreshPage(): Promise<void> {
    // A frozen page is left for a blank one first, so it is opened again by its address.
    const url = this._frozen ? this._state.url : '';
    await this._navigate(page => (url ? page.goto(url, NAVIGATION_OPTIONS) : page.reload(NAVIGATION_OPTIONS)), 'reload');
  }

  async goBack(): Promise<void> {
    await this._navigate(page => page.goBack(NAVIGATION_OPTIONS), 'go back');
  }

  async goForward(): Promise<void> {
    await this._navigate(page => page.goForward(NAVIGATION_OPTIONS), 'go forward');
  }

  private _lastStatus: number | undefined;

  /** The site answered the last address opened here with "no such page" (404 or 410). */
  isMissing(): boolean {
    return this._lastStatus === 404 || this._lastStatus === 410;
  }

  /**
   * Links of the page whose text holds `text`, the shortest text first: a menu or footer the accessibility tree leaves out
   * (hidden until hovered, drawn for another screen width) still has them, and the text alone gave nothing to open.
   */
  async linksNamed(text: string, limit = 3): Promise<{ label: string; href: string }[]> {
    if (!this._puppeteerPage) return [];
    return this._puppeteerPage.evaluate(
      (wanted, max) =>
        Array.from(document.links)
          .map(link => ({ label: (link.textContent || link.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(), href: link.href }))
          .filter(({ label, href }) => /^https?:/.test(href) && label.toLowerCase().includes(wanted))
          .sort((a, b) => a.label.length - b.label.length)
          .filter((link, i, all) => all.findIndex(other => other.href === link.href) === i)
          .slice(0, max)
          .map(({ label, href }) => ({ label: label.slice(0, 80), href })),
      text.replace(/\s+/g, ' ').trim().toLowerCase(),
      limit,
    );
  }

  private async _navigate(navigation: (page: PuppeteerPage) => Promise<unknown>, label: string): Promise<void> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }
    logger.info(label);
    const frozen = this._frozen && !(await this._answers());
    this._frozen = false;
    this.invalidateCache();
    this._agentNavigating = true;
    this._blockedUrl = null;
    this._lastStatus = undefined;
    let failure: Error | null = null;
    let status: number | undefined;
    if (frozen && !label.startsWith('go ')) {
      // A page whose script never ends holds its tab: another address of the same site would wait for it forever. A blank
      // page opens in a process of its own, and the tab works again. (Chrome lets no extension end the script itself.)
      logger.warning('Leaving a page that does not answer by way of a blank one');
      await withTimeout(this._pageClient().send('Page.navigate', { url: 'about:blank' }), 2000, 'blank page').catch(() => undefined);
    }
    try {
      const response = (await this._untilUsable(navigation(this._puppeteerPage))) as { status?: () => number } | null;
      status = typeof response?.status === 'function' ? response.status() : undefined;
    } catch (error) {
      this._throwIfBlocked();
      if (!(error instanceof Error)) throw error;
      if (/timeout/i.test(error.message)) logger.warning(`${label} timed out; continuing with the partly loaded page`);
      else if (needsReload(undefined, error.message)) failure = error;
      else throw error;
    } finally {
      this._agentNavigating = false;
      this._actedAt = Date.now();
    }
    this._lastStatus = status;
    this._throwIfBlocked();
    // A network error or a 429/5xx answer is usually gone on the second try, and an agent that is shown the error
    // page calls the task infeasible instead of retrying (WAREX). Reload once, before anything reads the page.
    if (failure || needsReload(status)) {
      logger.warning(`${label} met ${failure ? failure.message : `HTTP ${status}`}; reloading once before reading the page`);
      this._agentNavigating = true;
      try {
        await sleep(status === 429 ? 1000 : 300);
        await this._puppeteerPage.reload(NAVIGATION_OPTIONS);
      } catch (error) {
        if (failure) throw failure;
        logger.warning(`the reload after HTTP ${status} failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this._agentNavigating = false;
      }
    }
    const url = this._puppeteerPage?.url();
    if (url) this.updateUrl(url);
  }

  /**
   * The navigation, or null once it is slow and the page is there without it: the document is parsed and has held still
   * for a while, and only its deferred scripts are outstanding. Eight of 67 live navigations waited out the full 15 s and
   * then read a complete page. A document still being parsed is waited for as before.
   */
  private async _untilUsable(navigation: Promise<unknown>): Promise<unknown> {
    let done = false;
    const startedAt = Date.now();
    const usable = async () => {
      await sleep(SLOW_NAVIGATION_MS - PARSED_STILL_MS);
      while (!done && this._puppeteerPage) {
        const page = this._puppeteerPage;
        // The page being left is parsed and still too: only a document that began after this navigation did counts.
        const parsed = await withTimeout(
          page.evaluate(since => document.readyState !== 'loading' && performance.timeOrigin >= since, startedAt),
          500,
          'ready state',
        ).catch(() => false);
        if (!parsed) this._still = null;
        else if ((await this._heldStillMs(page)) >= PARSED_STILL_MS) break;
        await sleep(250);
      }
      return null;
    };
    // The one that loses the race must not surface as an unhandled rejection.
    navigation.catch(() => undefined);
    return Promise.race([navigation, usable()]).finally(() => {
      done = true;
    });
  }

  // scroll to a percentage of the page or element
  // if yPercent is 0, scroll to the top of the page, if 100, scroll to the bottom of the page
  // if elementNode is provided, scroll to a percentage of the element
  // if elementNode is not provided, scroll to a percentage of the page
  async scrollToPercent(yPercent: number, elementNode?: DOMElementNode): Promise<void> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }
    if (!elementNode) {
      await this._puppeteerPage.evaluate(scrollPage, { percent: yPercent });
    } else {
      const element = await this.locateElement(elementNode);
      if (!element) {
        throw new Error(`Element: ${elementNode} not found`);
      }

      // Find the nearest scrollable ancestor
      const scrollableElement = await this._findNearestScrollableElement(element);
      if (!scrollableElement) {
        throw new Error(`No scrollable ancestor found for element: ${elementNode}`);
      }

      await scrollableElement.evaluate((el, yPercent) => {
        const scrollHeight = el.scrollHeight;
        const viewportHeight = el.clientHeight;
        const scrollTop = (scrollHeight - viewportHeight) * (yPercent / 100);
        el.scrollTo({
          top: scrollTop,
          left: el.scrollLeft,
          behavior: 'instant',
        });
      }, yPercent);
    }
  }

  /** Scrolls the page, or the element's nearest scrollable ancestor, by `pages` of its visible height (negative is up). */
  async scrollByPages(pages: number, elementNode?: DOMElementNode): Promise<void> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }

    if (!elementNode) {
      await this._puppeteerPage.evaluate(scrollPage, { pages });
      return;
    }
    const element = await this.locateElement(elementNode);
    if (!element) {
      throw new Error(`Element: ${elementNode} not found`);
    }
    const scrollableElement = await this._findNearestScrollableElement(element);
    if (!scrollableElement) {
      throw new Error(`No scrollable ancestor found for element: ${elementNode}`);
    }
    await scrollableElement.evaluate((el, pages) => {
      el.scrollBy({ top: pages * el.clientHeight, behavior: 'instant' });
    }, pages);
  }

  /** Presses a key or shortcut `repeat` times in the focused element, or in `node` after focusing it. */
  async sendKeys(keys: string, node?: DOMElementNode, repeat = 1): Promise<void> {
    const { modifiers, key } = normalizeKeyCombo(keys);
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer page is not connected');
    }
    this._actedAt = Date.now();
    let presses = repeat;
    if (node) {
      const handle = await this._requireHandle(node);
      if (key === 'Enter' && modifiers.length === 0) await withTimeout(handle.evaluate(suggestionsSettled, SUGGESTIONS_MS), SUGGESTIONS_MS + 500, 'suggestions').catch(() => undefined);
      const inChildFrame = !!node.frame && node.frame !== this._puppeteerPage.mainFrame();
      const focused = await handle.evaluate((el, inFrame) => {
        (el as HTMLElement).focus();
        // In a frame the element can be its document's active one while the keys still go to the page around it.
        return (el.getRootNode() as Document | ShadowRoot).activeElement === el && (!inFrame || el.ownerDocument.hasFocus());
      }, inChildFrame);
      // ponytail: programmatic focus cannot enter a cross-site frame and misses unfocusable elements, so those get a
      // real click, which on a slider track also moves the value; a CDP DOM.focus would avoid that if it matters.
      if (!focused) {
        await this._dispatchMouse(handle, 'click', { checkCover: false });
        // On a button, link or checkbox that click is already what Enter or Space would have done: once is enough.
        const activates = await handle
          .evaluate(el => el.matches('button, a[href], summary, input[type=button], input[type=submit], input[type=reset], input[type=checkbox], input[type=radio], [role=button], [role=link], [role=checkbox], [role=switch], [role=radio], [role=menuitem], [role=tab], [role=option]'))
          .catch(() => true);
        if (activates && modifiers.length === 0 && (key === 'Enter' || key === 'Space' || key === ' ')) presses--;
      }
    }
    const keyboard = this._puppeteerPage.keyboard;
    // A key press that opened a dialog ends the repeats: nothing reaches the page until the dialog is answered.
    for (let pressed = 0; pressed < presses && !this._pendingDialog; pressed++) {
      try {
        for (const modifier of modifiers) await keyboard.down(modifier);
        // A key that opens a dialog is not acknowledged until the dialog closes.
        await Promise.race([keyboard.press(key), sleep(1500)]);
      } finally {
        for (const modifier of [...modifiers].reverse()) {
          await keyboard.up(modifier).catch(() => undefined);
        }
      }
    }
  }

  /** Scrolls the nth visible match of the text (case-insensitive, open shadow roots and every frame included) into view. */
  async scrollToText(text: string, nth = 1): Promise<boolean> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }
    let remaining = nth;
    for (const frame of answeringFrames(this._puppeteerPage)) {
      const found = await withTimeout(
        frame.evaluate(
          (needle, wanted) => {
            const matches: Element[] = [];
            const visit = (root: Node) => {
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
              for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
                if (node.nodeType === Node.TEXT_NODE) {
                  const parent = node.parentElement;
                  if (parent && matches[matches.length - 1] !== parent && node.textContent?.toLowerCase().includes(needle)) {
                    const rect = parent.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) matches.push(parent);
                  }
                } else if ((node as Element).shadowRoot) {
                  visit((node as Element).shadowRoot as ShadowRoot);
                }
              }
            };
            visit(document.body ?? document.documentElement);
            let target: Element | undefined = matches[wanted - 1];
            // Words that run over several elements (a label and its value, a sentence with a link in it): the smallest
            // element that holds them all. Read without its spaces, which the page does not write between two blocks.
            const packed = needle.replace(/\s+/g, '');
            if (!matches.length && wanted === 1 && packed.length >= 6) {
              const holds = (el: Element) =>
                !/^(script|style|noscript|template)$/i.test(el.tagName) && el.getBoundingClientRect().height > 0 && (el.textContent ?? '').replace(/\s+/g, '').toLowerCase().includes(packed);
              for (let next = Array.from(document.body?.children ?? []).find(holds); next; next = Array.from(next.children).find(holds)) target = next;
            }
            target?.scrollIntoView({ block: target.getBoundingClientRect().height > window.innerHeight ? 'start' : 'center', behavior: 'instant' });
            return target ? -1 : matches.length;
          },
          text.trim().toLowerCase(),
          remaining,
        ),
        2000,
        'scroll to text',
      ).catch(() => 0);
      if (found < 0) return true;
      remaining -= found;
    }
    return false;
  }

  /** Whether the tab is in the background, or cannot say. */
  async isHidden(): Promise<boolean> {
    return (await withTimeout(Promise.resolve(this._puppeteerPage?.evaluate(() => document.hidden)), 500, 'visibility').catch(() => true)) ?? true;
  }

  /** Scrolls to where most of these texts stand together, unless as many are on screen already. Returns those now in view. */
  async scrollToMost(texts: string[]): Promise<string[]> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) return [];
    return withTimeout(
      this._puppeteerPage.mainFrame().evaluate(needles => {
        const found: { text: number; y: number; element: Element }[] = [];
        const visit = (root: Node) => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
          for (let node: Node | null = walker.currentNode; node && found.length < 1000; node = walker.nextNode()) {
            if (node.nodeType !== Node.TEXT_NODE) {
              if ((node as Element).shadowRoot) visit((node as Element).shadowRoot as ShadowRoot);
              continue;
            }
            const element = node.parentElement;
            const words = (node.textContent ?? '').toLowerCase();
            const hits = element ? needles.flatMap((needle, i) => (words.includes(needle) ? [i] : [])) : [];
            if (!element || !hits.length || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
            const { top, height, width } = element.getBoundingClientRect();
            if (width > 0 && height > 0) for (const text of hits) found.push({ text, y: top + height / 2, element });
          }
        };
        visit(document.body ?? document.documentElement);
        if (!found.length) return [];
        const between = (from: number, to: number) => found.filter(({ y }) => y >= from && y <= to);
        const count = (part: typeof found) => new Set(part.map(({ text }) => text)).size;
        // Less than the screen's height: a bar fixed to its top or bottom covers some of it.
        const span = window.innerHeight * 0.7;
        let best = between(0, window.innerHeight);
        let most = count(best);
        let moved = false;
        for (const { y } of found) {
          const part = between(y, y + span);
          if (count(part) > most) [best, most, moved] = [part, count(part), true];
        }
        const shown = [...new Set(best.map(({ text }) => needles[text]))];
        if (!moved) return shown;
        const ys = best.map(({ y }) => y);
        const middle = (Math.min(...ys) + Math.max(...ys)) / 2;
        best.reduce((a, b) => (Math.abs(b.y - middle) < Math.abs(a.y - middle) ? b : a)).element.scrollIntoView({ block: 'center', behavior: 'instant' });
        return shown;
      }, texts.slice(0, 40).map(text => text.toLowerCase())),
      2000,
      'scroll to the answer',
    );
  }

  /** Scrolls an element of the last read into the middle of the screen. */
  async scrollToElement(node: DOMElementNode): Promise<void> {
    const handle = await this.locateElement(node);
    await handle?.evaluate(element => (element as Element).scrollIntoView({ block: 'center', behavior: 'instant' }));
  }

  /** Scrolls the chart, drawing or large picture whose surroundings say most of `words` into view. False when there is none. */
  async scrollToVisual(words: string[]): Promise<boolean> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) return false;
    return withTimeout(
      this._puppeteerPage.mainFrame().evaluate(wanted => {
        let best: { element: Element; score: number; area: number } | null = null;
        for (const element of Array.from(document.querySelectorAll('svg, canvas, img, iframe, object'))) {
          const { width, height } = element.getBoundingClientRect();
          if (width < 250 || height < 150 || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
          // The nearest block around it that says something is its caption or section.
          let around = element.parentElement;
          while (around && around !== document.body && (around.textContent ?? '').trim().length < 60) around = around.parentElement;
          const text = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('alt') ?? ''} ${around && around !== document.body ? around.textContent : ''}`.slice(0, 3000).toLowerCase();
          const score = wanted.filter(word => text.includes(word)).length;
          if (score > 0 && (!best || score > best.score || (score === best.score && width * height > best.area))) best = { element, score, area: width * height };
        }
        best?.element.scrollIntoView({ block: 'center', behavior: 'instant' });
        return best !== null;
      }, words.map(word => word.toLowerCase())),
      2000,
      'scroll to visual',
    );
  }

  /**
   * The live element for a node of the last read, adopted by backendNodeId in the frame it came from.
   *
   * A re-render between the read and the action replaces the node, and the adoption fails with "Node is detached
   * from document" even though the same control is still on the page under a new node. One fresh read is taken and
   * the element followed by identity before giving up; the traces show that retry usually succeeding, and each
   * failure the model has to recover from instead costs a replan.
   */
  async locateElement(element: DOMElementNode): Promise<ElementHandle | null> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage || element.backendNodeId == null) {
      return null;
    }
    const adopt = async (node: DOMElementNode): Promise<ElementHandle> => {
      const frame = node.frame ?? this._puppeteerPage!.mainFrame();
      const handle = (await frame.mainRealm().adoptBackendNode(node.backendNodeId!)) as unknown as ElementHandle;
      // A node the page has replaced but still holds on to is adopted without complaint, and only the click fails (live, a
      // rental site's filter bar: four steps lost).
      if ((await handle.evaluate(el => el.isConnected)) === false) throw new Error('Node is detached from document');
      return handle;
    };
    try {
      return await adopt(element);
    } catch (error) {
      const replacement = await this._afterFreshRead(element);
      if (replacement) {
        try {
          return await adopt(replacement);
        } catch {
          // Gone in the fresh read too; fall through to the warning below.
        }
      }
      logger.warning(`${element} is no longer in the page: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** The same element in a read taken now, or null when the page no longer has it (or has two that would fit). */
  private async _afterFreshRead(element: DOMElementNode): Promise<DOMElementNode | null> {
    this.invalidateCache();
    const state = await this.getState().catch(() => null);
    if (!state) return null;
    const index = resolveByIdentity(element, state.selectorMap);
    const found = index === null ? null : (state.selectorMap.get(index) ?? null);
    return found && found.backendNodeId != null ? found : null;
  }

  private async _requireHandle(node: DOMElementNode): Promise<ElementHandle> {
    this._actedAt = Date.now();
    const handle = await this.locateElement(node);
    if (!handle) {
      // No index: the number the model was shown is not the number this node carries after a re-read, and naming
      // one it never saw sent it clicking an unrelated element in a live run.
      throw new Error(
        'That element is no longer available: the page replaced or removed it. Read the page again and use the index the new list gives it.',
      );
    }
    return handle;
  }

  private _pageClient(): CDPSession {
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer is not connected');
    }
    return (this._puppeteerPage.mainFrame() as unknown as { client: CDPSession }).client;
  }

  /**
   * One mouse gesture on an element: scroll it into view, refuse it when disabled or covered, then send the
   * move/press/release events once. Events are never re-sent: an unacknowledged press may still land, and
   * a second one would click twice. Coordinates from clickablePoint include iframe offsets.
   */
  private async _dispatchMouse(
    handle: ElementHandle,
    kind: 'click' | 'right' | 'hover',
    { clickCount = 1, checkCover = true } = {},
  ): Promise<MouseOutcome> {
    const sized = await handle.evaluateHandle(pointerTarget);
    const target = (sized.asElement() as ElementHandle | null) ?? handle;
    if (kind === 'click' && clickCount === 1) {
      const key = await target.evaluate(keyboardOnly).catch(() => null);
      if (key === 'Enter' || key === 'Space') {
        this._fileChooserOpened = false;
        // A key that opens a dialog is not acknowledged until the dialog closes.
        await Promise.race([this._puppeteerPage!.keyboard.press(key), sleep(1500)]);
        return { dialog: this.pendingDialog ?? undefined, fileChooser: this._fileChooserOpened };
      }
    }
    // A refused gesture must leave the page where it found it: the scroll below moved an open consent dialog out of
    // the element list's viewport window in a live run, and the model never saw its buttons again.
    // ponytail: the frame's own scroll only; a scroll container the element sits in is not restored.
    const scrolledFrom = await target.evaluate(() => [window.scrollX, window.scrollY] as [number, number]).catch(() => null);
    const restoreScroll = async () => {
      if (scrolledFrom) await target.evaluate((_el, x, y) => window.scrollTo(x, y), ...scrolledFrom).catch(() => {});
    };
    // The agent's own overlay is one fixed host with pointer-events: none, so it can no longer cover a target the
    // way the old draggable capsule did (Online-Mind2Web, Trader Joe's); nothing has to be disarmed before a click.
    // A target that is briefly covered (a toast, a sticky header right after the scroll), still sliding, or in a panel
    // still opening is looked at again for a moment. Nothing has been sent to the page yet, so nothing happens twice.
    let deadline = Date.now() + CLICK_READY_MS;
    let clickThrough = false;
    let loading = false;
    let closedPopup: string | undefined;
    let unseen = false;
    let point: { x: number; y: number } = { x: 0, y: 0 };
    for (let attempt = 0; ; attempt++) {
      await target.scrollIntoView();
      await target.evaluate(scrollPastSticky);
      let blocker = await target.evaluate(coverBlocker, kind === 'hover', checkCover);
      if (blocker?.bar && attempt > 0 && (await target.evaluate(scrollClearOfBar))) {
        // A header that slides back in when the page scrolls up has done so by now.
        await sleep(200);
        blocker = await target.evaluate(coverBlocker, kind === 'hover', checkCover);
      }
      // Covered only by an empty, transparent box that is no dialog or bar (a live refusal named an unnamed <div> the
      // model could do nothing about): nothing to close, so after one more look the element itself is clicked below.
      clickThrough = Boolean(blocker?.clickThrough && kind === 'click' && clickCount === 1);
      const blocked = blocker?.message && !(clickThrough && attempt > 0) ? blocker : null;
      // A target that is still sliding gets the gesture where it was, not where it is.
      const moving = !blocked && (await target.evaluate(boxMoving).catch(() => false)) === true;
      let overFrame: Awaited<ReturnType<Page['_coverOverFrame']>> = null;
      if (!blocked && !moving) {
        try {
          point = await this._clickPoint(handle, target, blocker?.offset);
        } catch (error) {
          await restoreScroll();
          // On the page's own list of controls, with no box a mouse could hit (live: a site's filter toggles, a brand's
          // feature links, hidden boxes, refused 15 times in 10 runs). A screen reader presses these; so does this click.
          if (kind !== 'click' || clickCount !== 1 || !checkCover || !/no visible area/.test(String(error))) throw error;
          unseen = clickThrough = true;
          break;
        }
        if (checkCover) overFrame = await this._coverOverFrame(target, point);
        if (!overFrame) break;
      }
      // A disabled element stays so until the model fills in what the page waits for: refused at once.
      const transient = moving || overFrame || blocked?.covered || blocked?.collapsed;
      if (blocked?.loading && !loading) {
        loading = true;
        deadline += LOADING_SCREEN_MS - CLICK_READY_MS;
      }
      if (transient && Date.now() < deadline) {
        await sleep(150);
        continue;
      }
      // A pop-up with its own close button is closed here, once: refusing cost the model two or three steps each time
      // (6 of 32 real-site runs), and it clicked behind pop-ups it had been shown.
      if (blocked?.covered && !blocked.loading && kind === 'click' && closedPopup === undefined) {
        closedPopup = '';
        if (await this._closePopup(target)) {
          closedPopup = /"(.+)"/.exec(blocked.message ?? '')?.[1] ?? 'a pop-up';
          deadline = Date.now() + CLICK_READY_MS;
          continue;
        }
      }
      const message = overFrame
        ? await this._refusal(overFrame.host, overFrame.blocker, false, overFrame.at)
        : blocked
          ? await this._refusal(target, blocked, kind === 'hover')
          : 'The element is still moving (an animation, a sliding panel or a list still loading). Wait for the page to settle and try again; if it keeps moving, use a control that stands still.';
      await restoreScroll();
      throw new Error(overFrame ? message.replace('The element is', "The element's frame is") : message);
    }
    const { x, y } = point;

    // The overlay aimed its cursor from the page read; the scroll above has since moved the element. Tell it the exact
    // point the mouse events go to, and give the cursor the moment it needs to get there, so the press the user sees is the
    // press that happens. Decoration, so it never throws; a tab with no overlay costs no wait.
    if (!unseen && (await this._showPointer(target, { x, y }))) await sleep(POINTER_SETTLE_MS);

    const client = this._pageClient();
    const button = kind === 'right' ? 'right' : 'left';
    this._fileChooserOpened = false;
    this._windowOpened = false;
    // Tabs created while the gesture runs; a tab this one opens is created asynchronously, often after the click is
    // acknowledged, and a check made at that moment missed it.
    const createdTabs: chrome.tabs.Tab[] = [];
    const onTabCreated = (tab: chrome.tabs.Tab) => void createdTabs.push(tab);
    this._browserAdapter.addTabCreatedListener(onTabCreated);
    try {
      // A link that opens in another tab is worth waiting for as much as a scripted window.open: without the wait the
      // tab arrives after the check, the agent goes on working in the page it left, and the answer it needs is in a
      // tab it never looked at.
      const opensNewTab =
        this._windowOpened ||
        (await target.evaluate(el => {
          const link = (el as HTMLElement).closest('a');
          return link?.target === '_blank' || link?.hasAttribute('download') === true;
        }).catch(() => false));
      const outcome = clickThrough ? await this._clickInPage(unseen ? handle : target) : await this._sendMouseEvents(client, kind, button, x, y, clickCount);
      if (kind !== 'hover' && !outcome.dialog && (opensNewTab || this._windowOpened)) {
        for (const startedAt = Date.now(); createdTabs.length === 0 && Date.now() - startedAt < NEW_TAB_WAIT_MS; ) await sleep(50);
      }
      const opened = createdTabs.find(tab => tab.openerTabId === this._tabId) ?? (opensNewTab || this._windowOpened ? createdTabs[0] : undefined);
      if (opened?.id !== undefined && this._hasFirewall) {
        // The new tab has no session of ours to hold its requests: a denied one is closed as soon as it says where it goes.
        const tab = await this._browserAdapter.getTab(opened.id).catch(() => opened);
        const url = tab.pendingUrl || tab.url || opened.pendingUrl || opened.url || '';
        if (/^https?:/i.test(url) && !this._allowed(url)) {
          await this._browserAdapter.removeTab(opened.id).catch(() => undefined);
          throw new URLNotAllowedError(`URL: ${url} is not allowed`);
        }
      }
      return { ...outcome, ...(opened?.id !== undefined && { newTabId: opened.id }), ...(closedPopup && { closedPopup }), ...(unseen && { unseen }) };
    } finally {
      this._browserAdapter.removeTabCreatedListener(onTabCreated);
    }
  }

  /** Closes the pop-up over the target with the pop-up's own close button; false when it has none that is safe to press. */
  private async _closePopup(target: ElementHandle): Promise<boolean> {
    try {
      const layer = (await target.evaluateHandle(coverBlocker, false, true, undefined, true)).asElement() as ElementHandle<Element> | null;
      const closer = (await layer?.evaluateHandle(popupCloser))?.asElement() as ElementHandle<Element> | null | undefined;
      if (!closer) return false;
      const { x, y } = await closer.clickablePoint();
      const { dialog } = await this._sendMouseEvents(this._pageClient(), 'click', 'left', x, y, 1);
      await sleep(300);
      return !dialog;
    } catch {
      return false;
    }
  }

  private async _clickPoint(handle: ElementHandle, target: ElementHandle, offset?: { x: number; y: number }) {
    return target.clickablePoint(offset).catch(async () => {
      // A checkbox, radio or switch the page hides (no box at all) can still be operated from the keyboard, which is how a
      // screen reader does: say so, because a live run clicked one seven times and never ticked it.
      const toggles = await handle
        .evaluate(el => {
          const role = el.getAttribute('role');
          const type = (el as HTMLInputElement).type;
          return (el.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio')) || role === 'checkbox' || role === 'radio' || role === 'switch';
        })
        .catch(() => false);
      // "Off the page" in the old wording sent the model scrolling for it; the action has already scrolled to it.
      throw new Error(
        'The element has no visible area: it is hidden, or inside a collapsed section, menu or panel. Scrolling will not reveal it (actions already scroll to their element); open what contains it, click its visible label, or choose another element.' +
          (toggles ? ' This is a checkbox, radio or switch: send_keys with its index and the key Space toggles it without a click.' : ''),
      );
    });
  }

  /** What the parent documents paint over the point inside an iframe: the element's own document cannot see it. */
  private async _coverOverFrame(target: ElementHandle, point: { x: number; y: number }) {
    try {
      let frame = (target as ElementHandle<Element>).frame;
      while (frame?.parentFrame()) {
        const host = await frame.frameElement();
        const box = await host?.boundingBox();
        if (!host || !box) break;
        const at = { x: point.x - box.x, y: point.y - box.y };
        const blocker = await host.evaluate(coverBlocker, false, true, at);
        if (blocker?.message) return { host: host as ElementHandle, blocker, at };
        frame = frame.parentFrame()!;
      }
    } catch {
      // A frame that cannot be asked is not known to be covered: the gesture goes ahead as it would have.
    }
    return null;
  }

  /** The error text for a refused gesture, with the indexes of what closes the layer or opens the panel. */
  private async _refusal(target: ElementHandle, blocker: CoverBlocker, isHover: boolean, at?: { x: number; y: number }): Promise<string> {
    if (blocker.loading) {
      return `${blocker.message}, and it is still there after ${LOADING_SCREEN_MS / 1000} seconds. Nothing on this page can be used while it is up, and Enter does nothing either: open the address again once; if the loading screen comes back, this page of the site is not working now, so use another part of the site or say so in the answer`;
    }
    if (!blocker.buttons) return blocker.message!;
    const listed = await this._listWithin(target, isHover, at).catch(() => []);
    if (blocker.collapsed) {
      const opener = listed[0] ?? (blocker.buttons[0] && `the control "${blocker.buttons[0]}"`);
      return `${blocker.message}; open it first${opener ? ` with ${opener}` : ' (open what contains it)'}`;
    }
    const buttons = listed.length ? `; its buttons: ${listed.join(', ')}` : this._indexedButtons(blocker.buttons);
    const escape = /<[\w-]+> dialog\b|behind the dialog\b/.test(blocker.message!) ? ' (send_keys Escape closes most dialogs that have no close button)' : '';
    return `${blocker.message}${buttons}; close or move past it first${escape}`;
  }

  /**
   * The indexed elements in (or being) the covering layer or the opener, as `[n] "label"`. Matched by node, not by
   * label, so an unlabelled "X" or icon is named too; those and close-like ones come first.
   */
  private async _listWithin(target: ElementHandle, isHover: boolean, at?: { x: number; y: number }): Promise<string[]> {
    const selectorMap = this._cachedState?.selectorMap;
    if (!selectorMap) return [];
    const found = (await target.evaluateHandle(coverBlocker, isHover, true, at, true)).asElement() as ElementHandle<Element> | null;
    if (!found) return [];
    const { client, _id: frameKey } = found.frame as unknown as { client: CDPSession; _id: string };
    const { node } = await client.send('DOM.describeNode', { backendNodeId: await found.backendNodeId(), depth: -1, pierce: true });
    const inside = new Set<number>();
    const collect = (part: typeof node) => {
      inside.add(part.backendNodeId);
      [...(part.children ?? []), ...(part.shadowRoots ?? [])].forEach(collect);
    };
    collect(node);
    return [...selectorMap]
      .filter(([, element]) => inside.has(element.backendNodeId!) && (!element.frameKey || element.frameKey === frameKey))
      .map(([index, element]) => {
        const label = (element.attributes['aria-label'] || element.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
        const closes = !label || /close|dismiss|accept|agree|reject|decline|got it|no,? thanks|^ok$|^x$|[×✕✖]/i.test(label);
        return { closes, text: `[${index}] ${label ? `"${label.slice(0, 40)}"` : `<${element.tagName}> with no label`}` };
      })
      .sort((a, b) => Number(b.closes) - Number(a.closes))
      .slice(0, 6)
      .map(entry => entry.text);
  }

  /**
   * Where the element sits now, in top-level viewport pixels, for the on-page cursor. Sent after the gesture has
   * scrolled to the element and found it clickable, so a refused gesture never moves the cursor to it.
   */
  private async _showPointer(target: ElementHandle, point: { x: number; y: number }): Promise<boolean> {
    try {
      // Nobody watches a hidden tab (a Parallel or Research worker), so nothing is drawn there and nothing waits for it.
      if (await target.evaluate(() => document.hidden)) return false;
      const box = await target.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) return false;
      await this._browserAdapter.sendTabMessage(this._tabId, {
        type: 'AGENT_POINTER',
        rect: { x: box.x, y: box.y, w: box.width, h: box.height },
        point,
      } satisfies AgentPointerMessage);
      return true;
    } catch {
      // A tab without the content script, or one navigating away: the gesture itself is unaffected.
      return false;
    }
  }

  /** A DOM click, queued so that a dialog it opens cannot block the call; the dialog is still reported. */
  private async _clickInPage(target: ElementHandle): Promise<MouseOutcome> {
    await target.evaluate(el => void setTimeout(() => (el instanceof HTMLElement ? el.click() : el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))), 0));
    await sleep(150);
    return { dialog: this.pendingDialog ?? undefined, fileChooser: this._fileChooserOpened };
  }

  private async _sendMouseEvents(
    client: CDPSession,
    kind: 'click' | 'right' | 'hover',
    button: 'left' | 'right',
    x: number,
    y: number,
    clickCount: number,
  ): Promise<MouseOutcome> {
    // `buttons` is the bitmask of what is held down, and a real mouse always sends it: 0 while moving, the button's bit
    // while it is down, 0 again on release. Without it a press says no button is pressed, and a widget that reads
    // MouseEvent.buttons (menus, sliders, anything pointer-driven) ignores the click — half the clicks that changed
    // nothing in a live run worked when they were sent again.
    const held = button === 'right' ? 2 : 1;
    const events: Promise<unknown>[] = [
      client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0, pointerType: 'mouse' }),
    ];
    if (kind !== 'hover') {
      for (let count = 1; count <= clickCount; count++) {
        events.push(
          client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: held, modifiers: 0, clickCount: count, pointerType: 'mouse' }),
        );
        events.push(
          client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, modifiers: 0, clickCount: count, pointerType: 'mouse' }),
        );
      }
    }
    const startedAt = Date.now();
    // A dialog the click opens blocks the acknowledgement; stop waiting as soon as it shows instead of timing out.
    const dialogOrTimeout = (async () => {
      while (Date.now() - startedAt < 1500) {
        if (this._pendingDialog) return 'dialog' as const;
        await sleep(50);
      }
      return 'timeout' as const;
    })();
    const settled = await Promise.race([
      Promise.all(events).then(
        () => 'acked' as const,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      ),
      dialogOrTimeout,
    ]);
    const dialog = this.pendingDialog ?? undefined;
    record({
      level: settled === 'acked' || dialog ? 'info' : 'warning',
      kind: 'span',
      component: 'Page',
      msg: 'input dispatch',
      durationMs: Date.now() - startedAt,
      data: { kind, acked: settled === 'acked', dialogOpened: Boolean(dialog) },
    });
    if (settled instanceof Error) {
      throw settled;
    }
    return { dialog, fileChooser: this._fileChooserOpened };
  }

  /**
   * The covering layer's buttons as indexes of the last read, so the model can close it in its next call.
   * ponytail: matched by label; a label that also appears outside the layer may name that element's index instead.
   */
  private _indexedButtons(labels: string[]): string {
    const selectorMap = this._cachedState?.selectorMap;
    if (!selectorMap) return '';
    const named = labels.flatMap(label => {
      for (const [index, node] of selectorMap) {
        const nodeLabel = (node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(2)).replace(/\s+/g, ' ').trim();
        if (nodeLabel === label) return [`[${index}] "${label}"`];
      }
      return [];
    });
    return named.length > 0 ? `; its buttons: ${[...new Set(named)].join(', ')}` : '';
  }

  /**
   * Where an element is on screen right now, in top-level viewport pixels, or null when it has no box. For the on-page
   * cursor: the page read it was aimed from can be several actions old, and by then the page has scrolled.
   */
  async viewportBoxOf(node: DOMElementNode): Promise<{ x: number; y: number; w: number; h: number } | null> {
    try {
      const box = await (await this._requireHandle(node)).boundingBox();
      return box && box.width > 0 && box.height > 0 ? { x: box.x, y: box.y, w: box.width, h: box.height } : null;
    } catch {
      return null;
    }
  }

  async clickNode(node: DOMElementNode, clickCount = 1): Promise<MouseOutcome> {
    return this._dispatchMouse(await this._requireHandle(node), 'click', { clickCount });
  }

  async hoverNode(node: DOMElementNode): Promise<MouseOutcome> {
    return this._dispatchMouse(await this._requireHandle(node), 'hover');
  }

  async rightClickNode(node: DOMElementNode): Promise<MouseOutcome> {
    return this._dispatchMouse(await this._requireHandle(node), 'right');
  }

  /**
   * Puts a file into a file input: the element itself, else the input whose chooser a click on it opens, else a drop on
   * it. The File is built in the page from its bytes, since DOM.setFileInputFiles needs a path on disk.
   * ponytail: the chooser is caught on the main frame's session only; an upload button inside a cross-site iframe falls back to the drop.
   */
  async uploadFile(node: DOMElementNode, file: { name: string; type: string; data: string }): Promise<string> {
    const put = (target: ElementHandle, drop: boolean) =>
      target.evaluate(
        (element: Element, name: string, type: string, data: string, asDrop: boolean) => {
          const binary = atob(data);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], name, { type }));
          if (asDrop) {
            let taken = false;
            for (const kind of ['dragenter', 'dragover', 'drop']) {
              // What accepts a file says so by stopping the browser from opening it.
              taken = !element.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: transfer }));
            }
            return taken ? name : '';
          }
          const input = element as HTMLInputElement;
          input.files = transfer.files;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return Array.from(input.files ?? [], picked => picked.name).join(', ');
        },
        file.name,
        file.type,
        file.data,
        drop,
      );
    const handle = await this._requireHandle(node);
    if (await handle.evaluate((element: Element) => element instanceof HTMLInputElement && element.type === 'file')) {
      return `; the file field now holds: ${await put(handle, false)}`;
    }
    this._fileChooserNode = null;
    await this._dispatchMouse(handle, 'click');
    for (let waited = 0; this._fileChooserNode === null && waited < 1000; waited += 100) await sleep(100);
    if (this._fileChooserNode !== null && this._puppeteerPage) {
      const frame = node.frame ?? this._puppeteerPage.mainFrame();
      const input = (await frame.mainRealm().adoptBackendNode(this._fileChooserNode)) as unknown as ElementHandle;
      return `through the file chooser it opened; the file field now holds: ${await put(input, false)}`;
    }
    if (!(await put(handle, true))) {
      throw new Error(`${file.name} was not uploaded: this element opened no file chooser and takes no dropped file. If clicking it opened a dialog or a menu, use the file control in there.`);
    }
    return 'by dropping it on the element (it opened no file chooser)';
  }

  /** The form around the element (without one, around the focused element): its payment fields and submit buttons. */
  async formCommitInfo(node?: DOMElementNode): Promise<FormCommitInfo> {
    const form = node
      ? await (await this._requireHandle(node)).evaluate(inspectForm)
      : await (() => {
          if (!this._puppeteerPage) throw new Error('Puppeteer page is not connected');
          return this._puppeteerPage.evaluate(inspectForm, null);
        })();
    // A form's own controls are not where a modern checkout keeps the card, so the page as a whole is asked too.
    return { ...form, paymentContext: await this.paymentContext() };
  }

  /**
   * Whether this page is a place where money changes hands.
   *
   * `inspectForm` looks for a card field among `form.elements`, and on a hosted-field checkout there is never one
   * there: Stripe Elements, Adyen and Braintree all render the card input in a cross-origin iframe, which is not in
   * the form's element collection and whose document the page cannot read. So the check that exists to protect the
   * user's money was blind on exactly the pages it was written for.
   *
   * Three signals, any one of which is enough, and none of which needs to read inside the frame:
   *  - a frame served by a payment processor;
   *  - an iframe the page granted the Payment Request API, which the spec requires for a cross-origin payment frame;
   *  - a top-level address that is a checkout.
   *
   * Over-reporting is cheap here, because the agent's answer to a payment context is to hand the browser back to the
   * user rather than to press on.
   */
  async paymentContext(): Promise<boolean> {
    try {
      if (CHECKOUT_URL.test(this.url())) return true;
      const frames = this._puppeteerPage?.frames() ?? [];
      for (const frame of frames) {
        if (frame.detached) continue;
        let host = '';
        try {
          host = new URL(frame.url()).host;
        } catch {
          continue; // about:blank and the like
        }
        if (PAYMENT_HOSTS.some(pattern => pattern.test(host)) && (await shownFrame(frame))) return true;
      }
      // `allow` is read from the main document's markup: the attribute is the embedder's, not the frame's.
      if (!this._puppeteerPage) return false;
      return await this._puppeteerPage.evaluate(() =>
        Array.from(document.querySelectorAll('iframe[allow]')).some(frame => {
          const box = frame.getBoundingClientRect();
          const style = getComputedStyle(frame);
          return /\bpayment\b/i.test(frame.getAttribute('allow') ?? '') && box.width >= 40 && box.height >= 20 && style.visibility !== 'hidden' && style.display !== 'none';
        }),
      );
    } catch {
      // Unreadable is not "no": the caller treats an unknown as a payment context, as the rest of this gate does.
      return true;
    }
  }

  /**
   * Replaces the field's content with text and reads it back from the live element. Text goes in as one
   * Input.insertText (what an IME or paste does, so framework-controlled inputs see it); date, range and
   * similar inputs get their value set directly. Password values never leave this method.
   */
  async inputTextNode(node: DOMElementNode, text: string): Promise<InputOutcome> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._typeInto(node, text);
      } catch (error) {
        // The frame was replaced between finding the field and typing: live, a shop's first search failed twice on this and the
        // task left the only shop that had loaded. The field is found again in a new read; its content is replaced either way.
        if (!LOST_WORLD.test(error instanceof Error ? error.message : String(error))) throw error;
        const again = attempt < 3 ? await this._afterFreshRead(node) : null;
        if (!again) throw new Error('The element is no longer available: the page keeps replacing itself, and the field is not filled. Wait for the page to settle (wait_for), then use the field from the new list');
        node = again;
      }
    }
  }

  private async _typeInto(node: DOMElementNode, text: string): Promise<InputOutcome> {
    const handle = await this._requireHandle(node);
    const field = await handle.evaluate(el => {
      const input = el as HTMLInputElement;
      const tag = el.tagName.toLowerCase();
      if (input.disabled || el.getAttribute('aria-disabled') === 'true')
        return { error: 'The field is disabled: the page turns it on once what it waits for is filled or chosen; do that first' };
      if (input.readOnly)
        return {
          error:
            'The field is read-only: the page fills it through its own control (a picker, a list, a pair of buttons). Click the field or that control and choose the value there instead of typing',
        };
      // A code editor (Monaco, CodeMirror, Ace) takes input through a hidden textarea: selecting that selects nothing,
      // typing goes through auto-indent and auto-closing brackets, and its value is not the code. Live: a LeetCode
      // solution was inserted beside the old one, twice per attempt, until the editor held 718 lines that did not compile.
      if (el.closest('.monaco-editor, .cm-editor, .CodeMirror, .ace_editor')) return { mode: 'code', type: 'code', secret: false };
      // A choice or a button has no text to type: typing replaced a radio's value with "checked", so the form sent that
      // instead of the option (live T17). It is clicked, and a file input takes upload_file.
      if (tag === 'input' && ['radio', 'checkbox', 'button', 'submit', 'reset', 'image'].includes(input.type))
        return { error: `This is a ${input.type === 'radio' || input.type === 'checkbox' ? `${input.type} option` : 'button'}, not a text field: click it (click_element) instead of typing into it` };
      if (tag === 'input' && input.type === 'file') return { error: 'This is a file field: attach the file with upload_file' };
      if (tag !== 'input' && el.getAttribute('role') === 'slider') return { mode: 'slider', type: 'slider', secret: false };
      if (tag === 'input' && ['date', 'datetime-local', 'time', 'month', 'week', 'color', 'range'].includes(input.type)) {
        return { mode: 'setter', type: input.type, secret: false };
      }
      if (tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable) {
        const type = tag === 'input' ? input.type : tag === 'textarea' ? 'textarea' : 'contenteditable';
        return { mode: 'insert', type, secret: tag === 'input' && input.type === 'password' };
      }
      return { error: `A <${tag}> does not accept text; type into an input, textarea or editable element` };
    });
    if ('error' in field) {
      throw new Error(field.error);
    }
    if (field.mode === 'slider') return this._setSlider(handle, text);

    const converted = field.mode === 'setter' && text.trim() ? toNativeInputValue(text, field.type) : text;
    if (converted === null) {
      const examples: Record<string, string> = { date: '2024-05-20', time: '15:30', 'datetime-local': '2024-05-20T15:30', month: '2024-05', range: '50' };
      throw new Error(`"${text}" is not a ${field.type} this ${field.type} field accepts; type it like ${examples[field.type]} (it is set directly, not typed key by key)`);
    }
    const expected = converted;
    const readBack = () =>
      handle.evaluate(el =>
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el as HTMLElement).innerText ?? '',
      );
    const shownBefore = field.mode === 'insert' ? await readBack().catch(() => '') : '';
    const setValue = (value: string) =>
      handle.evaluate((el, next) => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        if (setter) setter.call(el, next);
        else (el as HTMLElement).innerText = next;
        // Composed, as the browser's own is: a web component listens for it from outside its shadow root.
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);

    if (field.mode === 'code') {
      const code = await this._setCodeEditor(handle, text);
      const same = code !== null && code.replace(/\s+$/gm, '').trim() === text.replace(/\s+$/gm, '').trim();
      return { matched: same, secret: false, actualLength: code?.length ?? 0, actual: code };
    }
    if (field.mode === 'setter') {
      // One handle of a two-handle slider goes by keys: live, setting the right one to 600 moved the left one there and put
      // the right one back to its end, so a budget was never applied. A lone slider that did not take the value gets them too.
      const paired =
        field.type === 'range' &&
        (await handle.evaluate(el => (el.parentElement?.parentElement ?? el.parentElement)?.querySelectorAll('input[type=range]').length === 2));
      if (!paired) await setValue(expected);
      if (field.type === 'range' && (paired || (await readBack()) !== expected) && !(await this._keysToRange(handle, Number(expected))) && paired)
        await setValue(expected);
    } else {
      // A real click puts focus in the field's own frame; programmatic focus cannot enter a cross-site iframe.
      await this._dispatchMouse(handle, 'click', { checkCover: false });
      await handle.evaluate(el => {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.focus();
          el.select();
          return;
        }
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      const keyboard = this._puppeteerPage!.keyboard;
      if (!text) {
        await withTimeout(keyboard.press('Backspace'), 2000, 'typing');
      } else if (field.type === 'contenteditable' && text.includes('\n')) {
        // A rich editor (Gmail's body) shows an inserted line break as a space: each line is inserted on its own, with
        // Shift+Enter between, which breaks the line in mail and chat editors alike and never sends.
        const lines = text.split(/\r?\n/);
        for (const [i, line] of lines.entries()) {
          if (i > 0) {
            try {
              await withTimeout(keyboard.down('Shift'), 2000, 'typing');
              await withTimeout(keyboard.press('Enter'), 2000, 'typing');
            } finally {
              await keyboard.up('Shift').catch(() => {});
            }
          }
          if (line) await withTimeout(this._pageClient().send('Input.insertText', { text: line }), 2000, 'typing');
        }
      } else if (typingMethod(text, field.type) === 'keys') {
        const delay = typingDelayMs(text.length);
        const type = () => withTimeout(keyboard.type(text, { delay }), 2000 + text.length * (50 + delay), 'typing');
        await type();
        // A field the page redraws on focus keeps only the last keys (live, "4000" became "0", and a price limit of 0 was
        // searched for): looked at before leaving the field, and typed again now that the page is done with it.
        const kept = await readBack().catch(() => text);
        if (kept && kept.length < text.length && text.endsWith(kept)) {
          await sleep(300);
          await handle.evaluate(el => (el as HTMLInputElement).select?.());
          await type();
        }
      } else {
        await withTimeout(this._pageClient().send('Input.insertText', { text }), 2000, 'typing');
        // Key listeners still see input: End moves the caret without changing the text.
        await withTimeout(keyboard.press('End'), 2000, 'typing');
      }
    }

    if (field.mode === 'insert') {
      // A person moves on from a field, and that is when calculators, quantity boxes and sliders bound to a number field
      // take the value (live Online-Mind2Web: the last of three typed fields, 50 TB, never left focus and the quota
      // slider stayed at 3 TB; a synthetic change event did not move it). Blurring fires the browser's own change, blur
      // and focusout. An autocomplete box keeps focus so its suggestions stay open.
      await handle
        .evaluate((el, typed) => {
          if (!(el instanceof HTMLInputElement) || el.list || el.getAttribute('role') === 'combobox' || el.hasAttribute('aria-autocomplete')) return;
          // Only where a number goes: a list of suggestions without any markup of its own closes when its box loses focus.
          const names = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' ');
          const amount = el.type === 'number' || /^(numeric|decimal)$/.test(el.inputMode) || (/^[\d.,\s%$€£₹]+$/.test(typed) && !/zip|post|pin|code|location|address|city|search|where|find/i.test(names));
          if (amount) el.blur();
        }, text)
        .catch(() => undefined);
    }
    const same = (value: string) => value.replace(/\s+/g, ' ').trim() === expected.replace(/\s+/g, ' ').trim();
    let actual = await readBack();
    // A field that opens a panel with a search box of its own hands the typing over: that box has the text, or takes it now
    // (live, "From" and "To" of a travel site were called empty with the airports already listed under the panel's box).
    if (actual.trim() === '' && expected.trim() && field.mode === 'insert' && !field.secret) {
      const taken = (
        await handle.evaluateHandle(el => {
          let active = el.ownerDocument.activeElement;
          while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
          const box = active?.getBoundingClientRect();
          const text = active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && /^(text|search|tel|email|url|number)$/.test(active.type));
          return text && active !== el && box && box.width > 8 && box.height > 8 && !(active as HTMLInputElement).readOnly ? active : null;
        })
      ).asElement() as ElementHandle<HTMLInputElement> | null;
      if (taken) {
        const value = () => taken.evaluate(el => el.value);
        if ((await value()) === '') await withTimeout(this._puppeteerPage!.keyboard.type(text, { delay: typingDelayMs(text.length) }), 2000 + text.length * 70, 'typing');
        const now = await value();
        if (same(now)) return { matched: true, secret: false, actualLength: now.length, actual: now };
      }
    }
    // Only a field the text never reached: one that shortened or formatted it (a limit, a phone mask) has it already.
    if (!same(actual) && field.mode === 'insert' && (actual.trim() === '' || actual === shownBefore)) {
      // Some pages swallow inserted text; set the value directly once and let the page's listeners see it.
      await setValue(text);
      actual = await readBack();
    }
    // A mask that only adds separators, (555) 123-4567, holds what was typed.
    const digits = (value: string) => (/^[^-a-z][^a-z.,]*$/i.test(value.trim()) ? value.replace(/\D/g, '') : '');
    const masked = digits(expected).length >= 6 && digits(expected) === digits(actual);
    return { matched: same(actual) || masked, secret: field.secret, actualLength: actual.length, actual: field.secret ? null : actual };
  }

  /** Moves a native slider to the step nearest a value with its own keys; false when it does not follow them. */
  private async _keysToRange(handle: ElementHandle, target: number): Promise<boolean> {
    const read = () => handle.evaluate(el => ({ now: Number((el as HTMLInputElement).value), step: Number((el as HTMLInputElement).step) || 1 }));
    await handle.focus();
    let { now, step } = await read();
    let page = Infinity;
    // Page keys move a tenth of the range, arrows one step.
    for (let presses = 0; presses < 150 && Math.abs(target - now) > step / 2; presses++) {
      const far = Math.abs(target - now) >= Math.min(page, 1e9) || page === Infinity;
      const up = target > now;
      const before = now;
      await withTimeout(this._puppeteerPage!.keyboard.press(far ? (up ? 'PageUp' : 'PageDown') : up ? 'ArrowUp' : 'ArrowDown'), 2000, 'slider key');
      ({ now, step } = await read());
      if (now === before) return false;
      if (far) page = Math.max(step, Math.abs(now - before));
    }
    return Math.abs(target - now) <= step / 2;
  }

  /**
   * Sets an ARIA slider the way a keyboard user does: Page keys while far, arrows near the value, Home/End for the
   * ends, reading aria-valuenow (or aria-valuetext, for one that shows words) after each press.
   */
  private async _setSlider(handle: ElementHandle, text: string): Promise<InputOutcome> {
    const read = () =>
      handle.evaluate(el => {
        const number = (name: string, fallback: number) => Number((el as Element).getAttribute(name) || fallback);
        return {
          now: number('aria-valuenow', NaN),
          text: ((el as Element).getAttribute('aria-valuetext') ?? '').trim(),
          min: number('aria-valuemin', 0),
          max: number('aria-valuemax', 100),
        };
      });
    const press = async (key: KeyInput) => {
      await withTimeout(this._puppeteerPage!.keyboard.press(key), 2000, 'slider key');
      return read();
    };
    let state = await read();
    const wanted = text.trim();
    const number = oneNumber(wanted);
    // A slider that says its amount ("$500") is set by that amount; aria-valuenow may only be its position.
    const amount = (of: typeof state) => oneNumber(of.text);
    const byAmount = Number.isFinite(amount(state));
    const value = (of: typeof state) => (byAmount ? amount(of) : of.now);
    const inRange = number >= state.min && number <= state.max;
    if (!state.text && Number.isNaN(state.now)) {
      throw new Error('This slider does not say what it holds, so it cannot be set; use a number field or buttons beside it if it has them');
    }
    if (!state.text && !inRange) {
      throw new Error(`This slider takes one number from ${state.min} to ${state.max}; "${wanted}" is not one`);
    }
    const reached = () => state.text.toLowerCase() === wanted.toLowerCase() || value(state) === number;
    const initial = { now: state.now, text: state.text };
    await handle.focus();
    // Keys go to whatever has the focus: without it they would change another control.
    if (!(await handle.evaluate(el => (el.getRootNode() as Document | ShadowRoot).activeElement === el))) {
      throw new Error('This slider cannot take the keyboard focus; use a number field or buttons beside it if it has them');
    }
    if (Number.isNaN(number) || (!byAmount && !inRange)) {
      // Words: walk up from the low end until the slider shows them.
      state = await press('Home');
      for (let presses = 0; presses < 100 && !reached(); presses++) {
        const next = await press('ArrowRight');
        if (next.now === state.now && next.text === state.text) break;
        state = next;
      }
    } else {
      if (!byAmount && number === state.min) state = await press('Home');
      else if (!byAmount && number === state.max) state = await press('End');
      // In amounts the size of a page is not known until one is pressed.
      let page = byAmount ? 0 : (state.max - state.min) / 10;
      let paging = true;
      for (let presses = 0; presses < 400 && !reached(); presses++) {
        const gap = number - value(state);
        const far = paging && Math.abs(gap) >= page;
        const next = await press(far ? (gap > 0 ? 'PageUp' : 'PageDown') : gap > 0 ? 'ArrowRight' : 'ArrowLeft');
        if (next.now === state.now && next.text === state.text) {
          if (!far) break;
          paging = false;
          continue;
        }
        if (far) page = Math.abs(value(next) - value(state));
        else if ((number - value(next)) * gap < 0) {
          // The value lies between two steps: stay on the nearer one.
          state = Math.abs(number - value(next)) > Math.abs(gap) ? await press(gap > 0 ? 'ArrowLeft' : 'ArrowRight') : next;
          break;
        }
        state = next;
      }
    }
    if (!reached() && state.now === initial.now && state.text === initial.text) {
      throw new Error('This slider did not move with the keyboard; use a number field or buttons beside it if it has them');
    }
    const actual = state.text || String(state.now);
    return { matched: reached(), secret: false, actualLength: actual.length, actual };
  }

  /**
   * Replaces a code editor's whole content and returns what the editor then holds, or null when it cannot be read.
   * The editor's own API first (exact: no auto-indent or bracket closing); else select all and a paste, which editors
   * insert as given rather than as typed.
   */
  private async _setCodeEditor(handle: ElementHandle<Element>, text: string): Promise<string | null> {
    const viaApi = (value: string | null) =>
      handle.evaluate((el, next) => {
        type Editor = { getContainerDomNode(): Element; getModel(): { getValue(): string; setValue(v: string): void } | null; focus(): void };
        const w = window as unknown as {
          monaco?: { editor?: { getEditors?(): Editor[] } };
          ace?: { edit(host: Element): { getValue(): string; setValue(v: string, cursor: number): void } };
        };
        const monacoHost = el.closest('.monaco-editor');
        if (monacoHost) {
          const editor = w.monaco?.editor?.getEditors?.().find(candidate => candidate.getContainerDomNode().contains(el));
          const model = editor?.getModel();
          if (!model) return null;
          if (next !== null) {
            model.setValue(next);
            editor!.focus();
          }
          return model.getValue();
        }
        const cm5 = el.closest('.CodeMirror') as (Element & { CodeMirror?: { getValue(): string; setValue(v: string): void } }) | null;
        if (cm5?.CodeMirror) {
          if (next !== null) cm5.CodeMirror.setValue(next);
          return cm5.CodeMirror.getValue();
        }
        const cm6 = el.closest('.cm-editor')?.querySelector('.cm-content') as
          | (Element & { cmView?: { view?: { state: { doc: { length: number; toString(): string } }; dispatch(t: unknown): void } } })
          | null;
        const view = cm6?.cmView?.view;
        if (view) {
          if (next !== null) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
          return view.state.doc.toString();
        }
        const aceHost = el.closest('.ace_editor');
        if (aceHost && w.ace) {
          const editor = w.ace.edit(aceHost);
          if (next !== null) editor.setValue(next, 1);
          return editor.getValue();
        }
        return null;
      }, value);

    const set = await viaApi(text).catch(() => null);
    if (set !== null) return set;

    // No reachable API: focus the editor, select all, and paste the text in one piece.
    await this._dispatchMouse(handle, 'click', { checkCover: false });
    const mac = await handle.evaluate(() => /Mac/i.test(navigator.platform));
    const keyboard = this._puppeteerPage!.keyboard;
    const modifier = mac ? 'Meta' : 'Control';
    await keyboard.down(modifier);
    await keyboard.press('KeyA');
    await keyboard.up(modifier);
    await handle.evaluate((_el, next) => {
      const target = document.activeElement ?? document.body;
      const data = new DataTransfer();
      data.setData('text/plain', next);
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
    await sleep(200);
    return viaApi(null).catch(() => null);
  }

  /** Selects by visible text: sets a native select, or opens an ARIA widget and clicks the matching option. */
  async selectOption(node: DOMElementNode, text: string): Promise<{ selected: boolean; confirmed: boolean; message: string }> {
    const handle = await this._requireHandle(node);
    const native = await handle.evaluate((el, wanted) => {
      if (!(el instanceof HTMLSelectElement)) return null;
      const options = Array.from(el.options);
      // The page read shows option names with collapsed spaces; an exact match first, then one ignoring spacing and case.
      const loose = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
      const option =
        options.find(candidate => candidate.text.trim() === wanted.trim()) ?? options.find(candidate => loose(candidate.text) === loose(wanted));
      if (!option) {
        // It may be in another list of the page, perhaps by a part of its name ("Board" under genres for "Board Game").
        const words = (value: string) => loose(value).split(/[^a-z0-9\u00c0-\uffff]+/).filter(word => word.length > 2);
        const asked = words(wanted);
        const elsewhere = Array.from(el.ownerDocument.querySelectorAll('select')).flatMap(other => {
          const held = other === el ? undefined : Array.from(other.options).find(each => {
            const own = words(each.text);
            return own.length > 0 && own.every(word => asked.includes(word));
          });
          return held ? [`"${held.text.trim()}" in the dropdown now showing "${other.selectedOptions[0]?.text.trim() ?? ''}"`] : [];
        });
        return {
          selected: false,
          confirmed: false,
          offered: elsewhere.length > 0 ? [] : options.map(candidate => candidate.text.trim()),
          message: `Option "${wanted}" not found. ${elsewhere.length > 0 ? `This page has ${elsewhere.slice(0, 3).join(', ')}. ` : ''}Available options: ${options.map(candidate => `"${candidate.text.trim()}"`).join(', ')}`,
        };
      }
      if (el.matches(':disabled') || option.matches(':disabled')) {
        const open = options.filter(candidate => !candidate.matches(':disabled')).map(candidate => `"${candidate.text.trim()}"`);
        return {
          selected: false,
          confirmed: false,
          message: el.matches(':disabled')
            ? 'This dropdown is switched off: do what the page asks for first.'
            : `Option "${wanted}" is switched off on the page and cannot be chosen. Options that can: ${open.join(', ')}`,
        };
      }
      // By the option, not its value: two options may share one.
      if (!option.selected) {
        option.selected = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { selected: true, confirmed: option.selected, message: `Selected option "${wanted}"` };
    }, text);
    const close = async (offered: string[], failed: { selected: boolean; confirmed: boolean; message: string }) => {
      // Lists write how many each option finds beside it ("Vegan (109)"), and their own capitals.
      const bare = (option: string) => option.replace(/\s*\([\d,.]+\+?\)$/, '').toLowerCase();
      const same = offered.filter(option => bare(option) === bare(text));
      const near = same.length === 1 && same[0] !== text ? same[0] : closeOption(offered, text);
      return near === null ? failed : { ...(await this.selectOption(node, near)), message: `Selected option "${near}", the one here for "${text}"` };
    };
    if (native) {
      const { selected, confirmed, message } = native;
      return close('offered' in native ? (native.offered ?? []) : [], { selected, confirmed, message });
    }

    let before: JSHandle<Element[]> | null = null;
    let option = await this._ariaOption(handle, text, before);
    if (!option) {
      before = await handle.evaluateHandle(listOptions, null, true);
      await this._dispatchMouse(await this._boxOf(handle), 'click', { checkCover: false });
      const deadline = Date.now() + 1000;
      while (!option && Date.now() < deadline) {
        await sleep(100);
        option = await this._ariaOption(handle, text, before);
      }
    }
    if (!option) {
      const available = await handle.evaluate(
        (el, options) => [...new Set(options.map(each => (each.textContent ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean))].slice(0, 60),
        await handle.evaluateHandle(listOptions, before, false),
      );
      return close(available, {
        selected: false,
        confirmed: false,
        message: `Option "${text}" not found${available.length ? `. Available options: ${available.map(o => `"${o}"`).join(', ')}` : ' after opening the dropdown'}`,
      });
    }
    // In a list with several choices the option carries the tick and the control's own text never changes.
    const ticked = (el: Element, sure: boolean) => {
      const now = el.isConnected || !el.id ? el : (el.ownerDocument.getElementById(el.id) ?? el);
      const box = now.querySelector<HTMLInputElement>('input[type="checkbox"], input[type="radio"]');
      if (box) return box.checked;
      if (now.getAttribute('aria-checked') !== null) return now.getAttribute('aria-checked') === 'true';
      // Single-choice lists also mark the option the pointer is on, so there it says nothing before the press.
      return now.getAttribute('aria-selected') === 'true' && (!sure || now.closest('[aria-multiselectable="true"]') !== null);
    };
    // A second press would take the choice back.
    if (await option.evaluate(ticked, true)) return { selected: true, confirmed: true, message: `Selected option "${text}" (it was chosen already)` };
    const address = this.url();
    await this._dispatchMouse(option, 'click', { checkCover: false });
    // A page that re-renders after the choice shows it a moment later: look for up to 2 s, not once after 100 (a live run
    // chose the same option eight times because the control had not changed yet when it was read, a rental site takes a second).
    let confirmed = false;
    for (const deadline = Date.now() + 2000; !confirmed && Date.now() < deadline; ) {
      await sleep(100);
      confirmed = await handle
        .evaluate((el, wanted) => {
          const shows = (candidate: Element | null) =>
            Boolean(candidate && `${(candidate as HTMLInputElement).value ?? ''} ${candidate.textContent ?? ''}`.includes(wanted));
          return shows(el) || shows(el.parentElement) || shows(el.parentElement?.parentElement ?? null) || shows(el.parentElement?.parentElement?.parentElement ?? null);
        }, text)
        .catch(() => false);
      confirmed ||= this.url() !== address || (await option.evaluate(ticked, false).catch(() => false));
    }
    return { selected: true, confirmed, message: `Selected option "${text}"` };
  }

  /** The element, or the first box around it a mouse can hit: many libraries keep the control of a list as an input of one pixel. */
  private async _boxOf(handle: ElementHandle): Promise<ElementHandle> {
    const box = await handle.evaluateHandle(el => {
      const small = (each: Element) => each.getBoundingClientRect().width < 8 || each.getBoundingClientRect().height < 8;
      let up: Element = el;
      while (small(up) && up.parentElement && up.parentElement !== el.ownerDocument.body) up = up.parentElement;
      return small(up) ? el : up;
    });
    return (box.asElement() as ElementHandle | null) ?? handle;
  }

  private async _ariaOption(handle: ElementHandle, text: string, before: JSHandle<Element[]> | null): Promise<ElementHandle | null> {
    const found = await handle.evaluateHandle(
      (_el, options, wanted) => options.find(option => (option.textContent ?? '').trim().replace(/\s+/g, ' ') === wanted) ?? null,
      await handle.evaluateHandle(listOptions, before, false),
      text.trim().replace(/\s+/g, ' '),
    );
    const element = found.asElement() as ElementHandle | null;
    if (!element) {
      await found.dispose();
    }
    return element;
  }

  /** Drags one element onto another: HTML5 draggables through drag interception, anything else with mouse moves. */
  async dragNode(sourceNode: DOMElementNode, targetNode: DOMElementNode): Promise<void> {
    const source = await this._requireHandle(sourceNode);
    const target = await this._requireHandle(targetNode);
    const page = this._puppeteerPage!;
    await source.scrollIntoView();
    const html5 = await source.evaluate(el => el.closest('[draggable="true"]') !== null);
    if (html5) {
      if (sourceNode.frameKey !== targetNode.frameKey) {
        throw new Error('Dragging between frames is not supported; drag within one frame.');
      }
      // Mouse events do not start an HTML5 drag in a tab driven over CDP, so the page receives the drag sequence
      // a browser would fire, with one shared DataTransfer.
      await source.evaluate((sourceElement, targetElement) => {
        const dataTransfer = new DataTransfer();
        const fire = (element: Element, type: string) => {
          const rect = element.getBoundingClientRect();
          element.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              dataTransfer,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
            }),
          );
        };
        fire(sourceElement, 'dragstart');
        fire(targetElement, 'dragenter');
        fire(targetElement, 'dragover');
        fire(targetElement, 'drop');
        fire(sourceElement, 'dragend');
      }, target);
      return;
    }
    const from = await source.clickablePoint();
    const to = await target.clickablePoint();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 15 });
    await page.mouse.up();
  }

  get pendingDialog(): PageDialog | null {
    const dialog = this._pendingDialog;
    return dialog ? { type: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue() || undefined } : null;
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<string> {
    const dialog = this._pendingDialog;
    if (!dialog) {
      return 'No dialog is showing.';
    }
    this._pendingDialog = null;
    this.invalidateCache();
    const description = `${dialog.type()} dialog "${dialog.message().slice(0, 200)}"`;
    try {
      if (accept) await dialog.accept(promptText);
      else await dialog.dismiss();
    } catch (error) {
      logger.warning(`Answering the ${description} failed: ${error instanceof Error ? error.message : String(error)}`);
      return `The ${description} was already closed.`;
    }
    return `${accept ? 'Accepted' : 'Dismissed'} the ${description}${accept && promptText !== undefined ? ' after entering the text' : ''}.`;
  }

  private async _waitForStableNetwork() {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer page is not connected');
    }

    // Images and fonts bring no text or controls: a read does not wait for them.
    const RELEVANT_RESOURCE_TYPES = new Set(['document', 'stylesheet', 'script', 'xhr', 'fetch']);

    const RELEVANT_CONTENT_TYPES = new Set(['text/html', 'text/css', 'application/javascript', 'application/json']);


    const pendingRequests = new Set<HTTPRequest>();
    let lastActivity = Date.now();

    const onRequest = (request: HTTPRequest) => {
      // Filter by resource type
      const resourceType = request.resourceType();
      if (!RELEVANT_RESOURCE_TYPES.has(resourceType)) {
        return;
      }

      // Filter out by URL patterns
      const url = request.url().toLowerCase();
      if (isBackgroundRequest(url)) {
        return;
      }

      // Filter out data URLs and blob URLs
      if (url.startsWith('data:') || url.startsWith('blob:')) {
        return;
      }

      // Filter out requests with certain headers
      const headers = request.headers();
      if (
        // biome-ignore lint/complexity/useLiteralKeys: <explanation>
        headers['purpose'] === 'prefetch' ||
        headers['sec-fetch-dest'] === 'video' ||
        headers['sec-fetch-dest'] === 'audio'
      ) {
        return;
      }

      pendingRequests.add(request);
      lastActivity = Date.now();
    };

    const onResponse = (response: HTTPResponse) => {
      const request = response.request();
      if (!pendingRequests.has(request)) {
        return;
      }

      // Filter by content type
      const contentType = response.headers()['content-type']?.toLowerCase() || '';

      // Skip streaming content
      if (
        ['streaming', 'video', 'audio', 'webm', 'mp4', 'event-stream', 'websocket', 'protobuf'].some(t =>
          contentType.includes(t),
        )
      ) {
        pendingRequests.delete(request);
        return;
      }

      // Only process relevant content types
      if (!Array.from(RELEVANT_CONTENT_TYPES).some(ct => contentType.includes(ct))) {
        pendingRequests.delete(request);
        return;
      }

      // Skip large responses
      const contentLength = response.headers()['content-length'];
      if (contentLength && Number.parseInt(contentLength) > 5 * 1024 * 1024) {
        // 5MB
        pendingRequests.delete(request);
        return;
      }

      pendingRequests.delete(request);
      lastActivity = Date.now();
    };

    // A request that failed (blocked, cancelled, refused) never gets a response: left in the set, it held the wait to its cap.
    const onFailed = (request: HTTPRequest) => {
      if (pendingRequests.delete(request)) lastActivity = Date.now();
    };

    // Add event listeners
    const page = this._puppeteerPage;
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', onFailed);

    const own = registrableDomain(new URL(page.url()).host);
    const foreign = (url: string) => {
      try {
        return registrableDomain(new URL(url).host) !== own;
      } catch {
        return false;
      }
    };
    const startTime = Date.now();
    let timedOut = false;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        await new Promise(resolve => setTimeout(resolve, 100));
        // Watched while the network goes quiet, so the check for a still page that follows need not start from nothing.
        const foreignOnly = pendingRequests.size > 0 && Array.from(pendingRequests).every(request => foreign(request.url()));
        const stillMs = pendingRequests.size === 0 || foreignOnly ? await this._heldStillMs(page) : 0;

        const now = Date.now();
        const timeSinceLastActivity = (now - lastActivity) / 1000; // Convert to seconds

        if (pendingRequests.size === 0 && timeSinceLastActivity >= this._config.waitForNetworkIdlePageLoadTime) {
          break;
        }

        // 68 of 222 live waits ran to the cap for a tracker, a captcha or an advert of another site, on a page that had long
        // stopped changing. Still told as busy, so a page left nearly empty or behind a spinner is waited for further.
        if (foreignOnly && stillMs >= FOREIGN_WAIT_MS / 2 && now - lastActivity >= FOREIGN_WAIT_MS) {
          timedOut = true;
          break;
        }

        const elapsedTime = (now - startTime) / 1000; // Convert to seconds
        if (elapsedTime > this._config.maximumWaitPageLoadTime) {
          timedOut = true;
          break;
        }
      }
    } finally {
      // Clean up event listeners
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfailed', onFailed);
    }
    // Which hosts keep a page from going idle decides whether the ignore list or the cap needs changing.
    const pendingHosts = [...new Set(Array.from(pendingRequests).map(r => {
      try {
        return `${r.resourceType()} ${new URL(r.url()).hostname}`;
      } catch {
        return 'unknown';
      }
    }))].slice(0, 10);
    record({
      level: 'info',
      kind: 'span',
      component: 'Page',
      msg: 'network idle',
      durationMs: Date.now() - startTime,
      data: { timedOut, pending: pendingRequests.size, pendingHosts },
    });
    return timedOut;
  }

  async waitForPageAndFramesLoad(timeoutOverwrite?: number): Promise<void> {
    // Start timing
    const startTime = Date.now();

    // Wait for page load
    try {
      this._networkBusy = await this._waitForStableNetwork();

      // Check if the loaded URL is allowed
      if (this._puppeteerPage) {
        await this._checkAndHandleNavigation();
      }
    } catch (error) {
      if (error instanceof URLNotAllowedError) {
        throw error;
      }
      console.warn('Page load failed, continuing...', error);
    }

    // Calculate remaining time to meet minimum wait time
    const elapsed = (Date.now() - startTime) / 1000; // Convert to seconds
    const minWaitTime = timeoutOverwrite || this._config.minimumWaitPageLoadTime;
    const remaining = Math.max(minWaitTime - elapsed, 0);

    console.debug(
      `--Page loaded in ${elapsed.toFixed(2)} seconds, waiting for additional ${remaining.toFixed(2)} seconds`,
    );

    // Sleep remaining time if needed
    if (remaining > 0) {
      await new Promise(resolve => setTimeout(resolve, remaining * 1000)); // Convert seconds to milliseconds
    }
  }

  /** The text of every frame of the page, each child frame under a header with its URL. */
  async getCompletePageContent(): Promise<string> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer page is not connected');
    }
    const main = this._puppeteerPage.mainFrame();
    const parts = await Promise.all(
      answeringFrames(this._puppeteerPage)
        .map(async frame => {
          const text = await withTimeout(frame.evaluate(pageTextWithShadowRoots), 2000, 'page text').catch(() => '');
          const trimmed = text.trim();
          if (!trimmed) return '';
          return frame === main ? trimmed : `[Frame ${frame.url()}]\n${trimmed}`;
        }),
    );
    return parts.filter(Boolean).join('\n\n');
  }

  /**
   * The page's readable content as markdown: headings, paragraphs, lists, tables and links, extracted in the page
   * itself. `main` drops navigation, footers and banners; `full` keeps everything the page renders. Frames are appended
   * under their address, as `getCompletePageContent` does. An extraction that fails or comes back empty falls back to
   * the raw page text, so a read never returns nothing where the old path returned something.
   */
  async readPageMarkdown(mode: 'main' | 'full'): Promise<string> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) {
      throw new Error('Puppeteer page is not connected');
    }
    const main = this._puppeteerPage.mainFrame();
    const parts = await Promise.all(
      answeringFrames(this._puppeteerPage)
        .map(async frame => {
          const blocks = await withTimeout(frame.evaluate(extractReadBlocks, mode), 5000, 'read page').catch(() => [] as ReadBlock[]);
          const markdown = blocksToMarkdown(blocks).trim();
          if (!markdown) return '';
          return frame === main ? markdown : `## [Frame ${frame.url()}]\n\n${markdown}`;
        }),
    );
    const markdown = parts.filter(Boolean).join('\n\n');
    return markdown || (await this.getCompletePageContent());
  }

  /** The address of the page's "next page" link, when it offers one; empty when it does not. */
  async nextPageHref(): Promise<string> {
    await this.ensurePuppeteerConnected();
    if (!this._puppeteerPage) return '';
    return withTimeout(this._puppeteerPage.evaluate(findNextPageHref), 2000, 'next page link').catch(() => '');
  }

  /**
   * Check the current page URL and handle if it's not allowed
   * @throws URLNotAllowedError if the current URL is not allowed
   */
  private async _checkAndHandleNavigation(): Promise<void> {
    if (!this._puppeteerPage) {
      return;
    }

    const currentUrl = this._puppeteerPage.url();

    // New tab pages (about:blank, chrome://new-tab-page) are a valid navigation state.
    // Only mark as invalid for URLs that are explicitly blocked.
    if (isNewTabPage(currentUrl)) {
      // Silently allow — do not change _validWebPage, do not throw
      return;
    }

    if (!isUrlAllowed(currentUrl, this._config.allowedUrls, this._config.deniedUrls)) {
      const errorMessage = `URL: ${currentUrl} is not allowed`;
      logger.error(errorMessage);

      // Navigate to home page or about:blank
      const safeUrl = this._config.homePageUrl || 'about:blank';
      logger.info(`Redirecting to safe URL: ${safeUrl}`);

      try {
        await this._puppeteerPage.goto(safeUrl);
      } catch (error) {
        logger.error(`Failed to redirect to safe URL: ${error instanceof Error ? error.message : String(error)}`);
      }

      throw new URLNotAllowedError(errorMessage);
    }
  }
}
