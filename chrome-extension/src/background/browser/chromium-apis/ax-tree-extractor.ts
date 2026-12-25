/**
 * Page perception from the accessibility tree, read per frame through puppeteer's CDP sessions.
 *
 * - Accessibility.getFullAXTree for every frame through that frame's session: same-process frames share the
 *   page session, cross-site (out-of-process) iframes have their own.
 * - One DOMSnapshot.captureSnapshot per session gives every node's layout box, real tag name and a few attributes.
 * - Each child frame's tree is stitched under its owner <iframe> (DOM.getFrameOwner).
 *
 * buildDomState and documentLayout are pure so the tree rules are testable without a browser.
 */
import type { CDPSession } from 'puppeteer-core/lib/esm/puppeteer/api/CDPSession.js';
import type { Frame } from 'puppeteer-core/lib/esm/puppeteer/api/Frame.js';
import type { Page as PuppeteerPage } from 'puppeteer-core/lib/esm/puppeteer/api/Page.js';
import type { CoordinateSet } from '../dom/history/view';
import { isCell, DOMElementNode, DOMTextNode, type DOMBaseNode, type DOMState } from '../dom/views';
import { createLogger } from '@src/background/log';

const logger = createLogger('AXTreeExtractor');

const FRAME_TIMEOUT_MS = 3000;
/** How long a main document too large to read in FRAME_TIMEOUT_MS is given. */
const LARGE_PAGE_TIMEOUT_MS = 12000;

interface AXValue {
  type?: string;
  value?: unknown;
}

export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  ignoredReasons?: Array<{ name: string; value?: AXValue }>;
  role?: AXValue;
  name?: AXValue;
  description?: AXValue;
  value?: AXValue;
  properties?: Array<{ name: string; value?: AXValue }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

interface NodeLayout {
  tagName: string;
  attributes: Record<string, string>;
  /** The page attached a click listener (or it is a natively clickable element). */
  clickable?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Corner radius in CSS pixels, so the overlay can glow in the element's own shape. */
  radius?: number;
  /** A scroll container's hidden content, in screens of its own visible height; the outermost one only. */
  scroll?: { above: number; below: number };
  /** Cut away entirely by an ancestor that hides its overflow: a collapsed panel, a carousel's other slides. */
  clipped?: boolean;
  /** Takes no pointer events, so nothing a person does can reach it (the agent's own overlay, decoration). */
  noPointer?: boolean;
  /** The words inside the element, for a node whose accessible name the tree dropped. */
  text?: string;
}

/** An element's painted box, in device pixels: what the covered mark is computed from. */
interface Layer {
  id: number;
  paintOrder: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Layout of one document, in that document's coordinates (CSS pixels). */
export interface DocumentLayout {
  scrollX: number;
  scrollY: number;
  nodes: Map<number, NodeLayout>;
  /** Painted boxes and DOM parents, for `coveringLayer`. */
  layers?: { boxes: Map<number, Layer>; parents: Map<number, number> };
}

/** Overflow settings that scroll rather than cut the content off. */
const SCROLLING_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);

/** The root scrollers are the page itself, which `scroll` moves without an index. */
const ROOT_TAGS = new Set(['html', 'body']);

/** Tags that are controls in themselves, for a node whose role the accessibility tree dropped. */
const NATIVE_CONTROL_TAGS = new Set(['a', 'button', 'input', 'select', 'summary', 'textarea']);

export interface FrameTree {
  key: string;
  /** The frame's document URL; links to the same site are shown as paths. */
  url?: string;
  parentKey?: string;
  /** backendNodeId of the <iframe> element in the parent frame that holds this frame. */
  hostBackendNodeId?: number;
  nodes: AXNode[];
  layout?: DocumentLayout;
  /** backendNodeIds of elements with their own pointer listeners (click, right-click, press, hover, drag). */
  pointerListeners?: Set<number>;
  frame?: Frame;
}

export interface SnapshotDocument {
  frameId: number;
  nodes: {
    nodeName?: number[];
    nodeType?: number[];
    backendNodeId?: number[];
    nodeValue?: number[];
    attributes?: number[][];
    parentIndex?: number[];
    isClickable?: { index: number[] };
    inputChecked?: { index: number[] };
  };
  layout: {
    nodeIndex: number[];
    bounds: number[][];
    styles?: number[][];
    /** Visible box of a scroll container, and the box its content scrolls in (includeDOMRects). */
    clientRects?: number[][];
    scrollRects?: number[][];
    /** Where each box sits in the page's paint order (includePaintOrder); what is painted later is on top. */
    paintOrders?: number[];
  };
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'slider',
  'spinbutton',
  'switch',
  'treeitem',
  // Roles Chrome has no ARIA name for are reported as its internal name (a date input, a color well).
  'DisclosureTriangle',
  'Date',
  'DateTime',
  'InputTime',
  'ColorWell',
]);

/** Native date and time inputs: the value they take, which is never what their segments show. */
const DATE_FORMATS: Record<string, string> = {
  date: 'YYYY-MM-DD',
  time: 'HH:MM',
  'datetime-local': 'YYYY-MM-DDTHH:MM',
  month: 'YYYY-MM',
  week: 'YYYY-Www',
};

/** Chrome's internal roles for the same inputs, for a field the layout snapshot did not reach. */
const DATE_ROLES = new Set(['Date', 'DateTime', 'InputTime']);

/** Listener types that make an element a pointer target for the user. */
const POINTER_EVENTS = new Set([
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'mousedown',
  'mouseup',
  'pointerdown',
  'pointerup',
  'touchstart',
  'mouseover',
  'mouseenter',
  'pointerover',
  'pointerenter',
  'dragstart',
]);

/** Roles that carry nothing for the model: text boxes duplicate their StaticText, markers and scrollbars are chrome. */
const SKIPPED_ROLES = new Set(['InlineTextBox', 'LineBreak', 'ListMarker', 'scrollbar']);

/** Non-interactive roles whose accessible name is not page text. */
const UNNAMED_ROLES = new Set(['RootWebArea', 'WebArea', 'generic', 'none', 'presentation']);

/** Properties that stay meaningful when false (a state the model may need to change). */
const STATE_PROPERTIES = new Set(['checked', 'expanded', 'selected', 'pressed']);

/** Properties used only to decide interactivity. */
const INTERNAL_PROPERTIES = new Set(['focusable', 'focused', 'editable', 'settable', 'root', 'hiddenRoot']);

/** DOM attributes the accessibility tree does not expose but the model needs (a password or date field). */
const SNAPSHOT_ATTRIBUTES = new Set([
  'type',
  'name',
  'placeholder',
  // A date box that cannot be typed into keeps its calendar (agents/navigator.ts).
  'readonly',
  'draggable',
  // Says a field holds a card number or a one-time code, whose value is not sent to the model.
  'autocomplete',
  // Totals of a virtualized grid or list, which the accessibility tree does not carry.
  'aria-rowcount',
  'aria-rowindex',
  'aria-setsize',
  'aria-posinset',
  // Which tab, page or chip is the chosen one; the accessibility tree carries neither.
  'aria-current',
  'data-state',
]);

const RATING_WORDS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5 };

/**
 * A rating a page draws only with CSS (`class="star-rating Three"`, `rating-4`, `stars-4-5`), as "3 of 5", or null. Such
 * stars have no text and no accessible name, so without this the model cannot see them and guesses (live X1 listed a
 * one-star book as four stars or more).
 */
export function ratingFromClass(className: string): string | null {
  const tokens = className.toLowerCase().split(/\s+/).filter(Boolean);
  const marked = tokens.some(token => /^(?:star-?)?ratings?(?:[-_]|$)|^stars?(?:[-_]|$)/.test(token));
  if (!marked) return null;
  for (const token of tokens) {
    const value = token.replace(/^(?:star-?)?ratings?[-_]?|^stars?[-_]?/, '');
    if (value in RATING_WORDS) return `${RATING_WORDS[value]} of 5`;
    const number = /^(\d)(?:[-_.](\d))?$/.exec(value);
    if (number && Number(number[1]) <= 5) return `${number[2] ? `${number[1]}.${number[2]}` : number[1]} of 5`;
  }
  return null;
}

/** Computed styles asked of every layout node, in this order. */
const SNAPSHOT_STYLES = ['border-top-left-radius', 'overflow-x', 'overflow-y', 'pointer-events', 'visibility', 'position', 'cursor', 'background-color', 'color', 'font-weight'] as const;
const STYLE = { radius: 0, overflowX: 1, overflowY: 2, pointerEvents: 3, visibility: 4, position: 5, cursor: 6, background: 7, color: 8, weight: 9 };

/**
 * Cursors a page gives what the user is meant to use. It is the one signal a framework cannot delegate away: React
 * attaches its handlers to the root, so a div with an onClick has no listener of its own to find.
 */
const POINTER_CURSORS = /^(pointer|grab|move|[a-z]+-resize)$/;

/**
 * A CSS length as the snapshot reports it, in CSS pixels; a percentage resolves against the element's shorter side,
 * which is how a rounded corner is measured. Anything else (calc, a keyword, empty) is no radius at all.
 */
export function parseRadius(value: string | undefined, width: number, height: number): number | undefined {
  if (!value) return undefined;
  const match = /^([\d.]+)(px|%)$/.exec(value.trim());
  if (!match) return undefined;
  const size = Number(match[1]);
  if (!Number.isFinite(size) || size <= 0) return undefined;
  const pixels = match[2] === '%' ? (size / 100) * Math.min(width, height) : size;
  // A pill is drawn with a huge radius; cap it at half the box so the overlay never draws a bigger curve than the element.
  return Math.min(pixels, Math.min(width, height) / 2);
}

const ROLE_TAGS: Record<string, string> = {
  button: 'button',
  link: 'a',
  textbox: 'input',
  searchbox: 'input',
  checkbox: 'input',
  radio: 'input',
  slider: 'input',
  spinbutton: 'input',
  switch: 'input',
  Date: 'input',
  DateTime: 'input',
  InputTime: 'input',
  option: 'option',
  menuitem: 'li',
  menuitemcheckbox: 'li',
  menuitemradio: 'li',
  treeitem: 'li',
  heading: 'h2',
  paragraph: 'p',
  image: 'img',
  img: 'img',
  list: 'ul',
  listitem: 'li',
  table: 'table',
  row: 'tr',
  cell: 'td',
  gridcell: 'td',
  columnheader: 'th',
  rowheader: 'th',
  Iframe: 'iframe',
  dialog: 'dialog',
  navigation: 'nav',
  main: 'main',
  form: 'form',
};

/**
 * Maps each backendNodeId with a layout box to its box, tag name and selected attributes. Snapshot boxes and
 * scroll offsets are in device pixels; `scale` (device pixels per CSS pixel) converts them to CSS pixels.
 */
export function documentLayout(doc: SnapshotDocument, strings: string[], scale = 1): DocumentLayout {
  const nodes = new Map<number, NodeLayout>();
  const nodeName = doc.nodes.nodeName ?? [];
  const backendNodeId = doc.nodes.backendNodeId ?? [];
  const attributes = doc.nodes.attributes ?? [];
  const clickable = new Set(doc.nodes.isClickable?.index ?? []);
  const scrollers = scrollContainers(doc, strings);
  const { clipped, layers, pointerCursor, notAllowed, noPointer, texts } = layoutSignals(doc, strings);
  doc.layout.nodeIndex.forEach((nodeIndex, i) => {
    const id = backendNodeId[nodeIndex];
    const bounds = doc.layout.bounds[i];
    // A node can own several layout objects (line boxes); the first is its own box.
    if (id === undefined || !bounds || nodes.has(id)) return;
    const selected: Record<string, string> = {};
    const pairs = attributes[nodeIndex] ?? [];
    for (let j = 0; j + 1 < pairs.length; j += 2) {
      const name = strings[pairs[j]];
      if (SNAPSHOT_ATTRIBUTES.has(name)) selected[name] = strings[pairs[j + 1]] ?? '';
      else if (name === 'class') {
        const rating = ratingFromClass(strings[pairs[j + 1]] ?? '');
        if (rating) selected['data-rating'] = rating;
      }
    }
    // "not-allowed" is how a page shows a control it has switched off without marking it disabled.
    if (notAllowed.has(nodeIndex)) selected.disabled = 'true';
    const width = bounds[2] / scale;
    const height = bounds[3] / scale;
    nodes.set(id, {
      tagName: (strings[nodeName[nodeIndex]] ?? '').toLowerCase(),
      attributes: selected,
      // A pointer cursor is the page saying the element is there to be used, however its handler is attached.
      clickable: clickable.has(nodeIndex) || pointerCursor.has(nodeIndex),
      x: bounds[0] / scale,
      y: bounds[1] / scale,
      width,
      height,
      radius: parseRadius(strings[doc.layout.styles?.[i]?.[STYLE.radius] ?? -1], width, height),
      scroll: scrollers.get(nodeIndex),
      clipped: clipped.has(nodeIndex) || undefined,
      noPointer: noPointer.has(nodeIndex) || undefined,
      text: texts.get(nodeIndex),
    });
  });
  labelHiddenChoices(doc, strings, nodes);
  labelIcons(doc, strings, nodes);
  markHighlighted(doc, strings, nodes);
  return { scrollX: (doc.scrollOffsetX ?? 0) / scale, scrollY: (doc.scrollOffsetY ?? 0) / scale, nodes, layers };
}

type Clip = [number, number, number, number];
const UNCLIPPED: Clip = [-Infinity, -Infinity, Infinity, Infinity];

/** `box` cut down to `clip` on the axes the clip applies to, in device pixels. */
function intersect(clip: Clip, x1: number, y1: number, x2: number, y2: number): Clip {
  return [Math.max(clip[0], x1), Math.max(clip[1], y1), Math.min(clip[2], x2), Math.min(clip[3], y2)];
}

const isEmpty = (clip: Clip) => clip[2] <= clip[0] || clip[3] <= clip[1];

/**
 * One walk of the snapshot for what the styles say about each box: what every ancestor that hides its overflow does
 * to it (an element cut away entirely sits in a closed panel — an accordion at height 0, a carousel's other slides),
 * what is left of it once scrollers and clips are applied (the boxes `coveringLayer` hit-tests), and what its cursor
 * says about using it.
 */
function layoutSignals(
  doc: SnapshotDocument,
  strings: string[],
): {
  clipped: Set<number>;
  layers: { boxes: Map<number, Layer>; parents: Map<number, number> };
  pointerCursor: Set<number>;
  notAllowed: Set<number>;
  noPointer: Set<number>;
  texts: Map<number, string>;
} {
  const clipped = new Set<number>();
  const pointerCursor = new Set<number>();
  const notAllowed = new Set<number>();
  const noPointer = new Set<number>();
  const texts = new Map<number, string>();
  const cursors: Array<string | undefined> = [];
  const boxes = new Map<number, Layer>();
  const parents = new Map<number, number>();
  const { styles, bounds, nodeIndex, paintOrders } = doc.layout;
  const parentIndex = doc.nodes.parentIndex ?? [];
  const nodeName = doc.nodes.nodeName ?? [];
  const nodeType = doc.nodes.nodeType ?? [];
  const backendNodeId = doc.nodes.backendNodeId ?? [];
  const firstBox = new Map<number, number>();
  nodeIndex.forEach((node, i) => {
    if (!firstBox.has(node)) firstBox.set(node, i);
  });
  // The clip an element's own box gets from its ancestors, and the one it passes to its children: `cut` counts only
  // overflow that hides content for good, `paint` counts scrollers too, since their content is drawn inside them.
  const ownCut: Clip[] = [];
  const innerCut: Clip[] = [];
  const ownPaint: Clip[] = [];
  const innerPaint: Clip[] = [];
  for (let node = 0; node < nodeName.length; node++) {
    const parent = parentIndex[node] ?? -1;
    const box = firstBox.get(node);
    const style = (which: number) => (box === undefined ? undefined : strings[styles?.[box]?.[which] ?? -1]);
    // Overflow on the root propagates to the viewport, so neither <html> nor <body> clips what it holds.
    const root = ROOT_TAGS.has((strings[nodeName[node]] ?? '').toLowerCase());
    // A fixed element is positioned against the viewport: no ancestor clips it.
    // ponytail: an absolutely positioned element whose containing block sits outside the clipper escapes it too;
    // that needs the position of every ancestor, so it waits until a page is seen to need it.
    const escapes = style(STYLE.position) === 'fixed';
    ownCut[node] = escapes || parent < 0 ? UNCLIPPED : innerCut[parent] ?? UNCLIPPED;
    ownPaint[node] = escapes || parent < 0 ? UNCLIPPED : innerPaint[parent] ?? UNCLIPPED;
    // Inherited unless the element has a box of its own to set it on; only an element that asks for a pointer itself
    // is a target, or every span inside a link would become one.
    const cursor = box === undefined ? cursors[parent] : style(STYLE.cursor);
    cursors[node] = cursor;
    if (box !== undefined && cursor !== undefined) {
      if (cursor !== cursors[parent] && POINTER_CURSORS.test(cursor)) pointerCursor.add(node);
      if (cursor === 'not-allowed') notAllowed.add(node);
    }
    if (style(STYLE.pointerEvents) === 'none') noPointer.add(node);
    if (parent >= 0 && backendNodeId[node] !== undefined) parents.set(backendNodeId[node], backendNodeId[parent]);
    // The text of a node the accessibility tree does not name (it dropped the names under aria-hidden), kept for the
    // few levels of wrappers a control puts around its own words.
    const value = nodeType[node] === 3 ? (strings[doc.nodes.nodeValue?.[node] ?? -1] ?? '').trim() : '';
    if (value) {
      let ancestor = parent;
      for (let up = 0; up < 4 && ancestor >= 0; up++, ancestor = parentIndex[ancestor] ?? -1) {
        const text = `${texts.get(ancestor) ?? ''} ${value}`.trim();
        texts.set(ancestor, text.length > 80 ? text.slice(0, 80) : text);
      }
    }
    const rect = box === undefined ? undefined : bounds[box];
    if (!rect || root) {
      innerCut[node] = ownCut[node];
      innerPaint[node] = ownPaint[node];
      continue;
    }
    const [x, y, width, height] = rect;
    const overflow = [style(STYLE.overflowX) ?? 'visible', style(STYLE.overflowY) ?? 'visible'];
    const edge = (axis: number, hides: (value: string) => boolean, low: number, high: number) =>
      hides(overflow[axis]) ? [low, high] : [-Infinity, Infinity];
    const cuts = (value: string) => value !== 'visible' && !SCROLLING_OVERFLOW.has(value);
    const hides = (value: string) => value !== 'visible';
    const clipOf = (test: (value: string) => boolean): Clip => {
      const [x1, x2] = edge(0, test, x, x + width);
      const [y1, y2] = edge(1, test, y, y + height);
      return [x1, y1, x2, y2];
    };
    const cut = clipOf(cuts);
    const paint = clipOf(hides);
    innerCut[node] = intersect(ownCut[node], cut[0], cut[1], cut[2], cut[3]);
    innerPaint[node] = intersect(ownPaint[node], paint[0], paint[1], paint[2], paint[3]);
    if (width <= 0 || height <= 0) continue;
    if (isEmpty(intersect(ownCut[node], x, y, x + width, y + height))) clipped.add(node);
    const id = backendNodeId[node];
    const visible = intersect(ownPaint[node], x, y, x + width, y + height);
    // Only what a click can land on: an element, painted, and taking pointer events.
    if (
      id === undefined ||
      box === undefined ||
      nodeType[node] !== 1 ||
      paintOrders === undefined ||
      isEmpty(visible) ||
      style(STYLE.pointerEvents) === 'none' ||
      style(STYLE.visibility) === 'hidden'
    ) {
      continue;
    }
    boxes.set(id, { id, paintOrder: paintOrders[box] ?? 0, x1: visible[0], y1: visible[1], x2: visible[2], y2: visible[3] });
  }
  return { clipped, layers: { boxes, parents }, pointerCursor, notAllowed, noPointer, texts };
}

/**
 * The part of the page painted over an element's centre, or undefined when nothing is: the outermost element of that
 * layer (a cookie banner's root, a modal's container), so the model is told what to deal with rather than which inner
 * box happened to be on top. Only boxes painted later than the element count, which leaves normal flow alone.
 */
export function coveringLayer(layout: DocumentLayout, backendNodeId: number): number | undefined {
  const { boxes, parents } = layout.layers ?? { boxes: new Map<number, Layer>(), parents: new Map<number, number>() };
  const self = boxes.get(backendNodeId);
  if (!self) return undefined;
  const x = (self.x1 + self.x2) / 2;
  const y = (self.y1 + self.y2) / 2;
  const above = new Set<number>();
  for (let parent = parents.get(backendNodeId); parent !== undefined && !above.has(parent); parent = parents.get(parent)) {
    above.add(parent);
  }
  const holds = (id: number) => {
    for (let parent: number | undefined = id; parent !== undefined; parent = parents.get(parent)) {
      if (parent === backendNodeId) return true;
    }
    return false;
  };
  let top: Layer | undefined;
  for (const layer of boxes.values()) {
    if (layer.paintOrder <= self.paintOrder || (top && layer.paintOrder <= top.paintOrder)) continue;
    if (layer.x1 > x || layer.x2 < x || layer.y1 > y || layer.y2 < y) continue;
    if (above.has(layer.id) || holds(layer.id)) continue;
    top = layer;
  }
  if (!top) return undefined;
  let outermost = top.id;
  for (let parent = parents.get(outermost); parent !== undefined && !above.has(parent); parent = parents.get(parent)) {
    outermost = parent;
  }
  return outermost;
}

/**
 * Elements whose content scrolls inside them, with how much of it sits outside their visible box (in screens of that
 * box). A page's own scrollbar is not one of them, and neither is a scroller inside another: the outermost one is the
 * handle `scroll {index}` needs, and nested ones only lengthen the list.
 */
// ponytail: vertical scrollers only, which is what `scroll` moves; a carousel that scrolls sideways is still read
// through its own controls.
function scrollContainers(doc: SnapshotDocument, strings: string[]): Map<number, { above: number; below: number }> {
  const found = new Map<number, { above: number; below: number }>();
  const { clientRects, scrollRects, styles, nodeIndex } = doc.layout;
  if (!clientRects || !scrollRects || !styles) return found;
  const parents = doc.nodes.parentIndex ?? [];
  const nodeName = doc.nodes.nodeName ?? [];
  const scrolling = new Set<number>();
  nodeIndex.forEach((node, i) => {
    const client = clientRects[i];
    const scroll = scrollRects[i];
    const overflow = strings[styles[i]?.[STYLE.overflowY] ?? -1];
    if (!client || !scroll || !SCROLLING_OVERFLOW.has(overflow)) return;
    if (ROOT_TAGS.has((strings[nodeName[node]] ?? '').toLowerCase())) return;
    const height = client[3];
    if (height <= 0 || scroll[3] <= height + 1) return;
    scrolling.add(node);
    // The node list is in document order, so an enclosing scroller has already been seen.
    for (let parent = parents[node]; parent !== undefined && parent >= 0; parent = parents[parent]) {
      if (scrolling.has(parent)) return;
    }
    const screens = (pixels: number) => Math.round((pixels / height) * 10) / 10;
    const above = screens(scroll[1]);
    const below = screens(scroll[3] - scroll[1] - height);
    if (above > 0 || below > 0) found.set(node, { above, below });
  });
  return found;
}

/**
 * A custom-styled checkbox or radio hides its input (no box) and draws its label, which is what gets clicked: the label
 * carries the input's state as checked="true|false", so the models can tell whether a filter took effect.
 */
function labelHiddenChoices(doc: SnapshotDocument, strings: string[], nodes: Map<number, NodeLayout>): void {
  const nodeName = doc.nodes.nodeName ?? [];
  const backendNodeId = doc.nodes.backendNodeId ?? [];
  const parents = doc.nodes.parentIndex ?? [];
  const checked = new Set(doc.nodes.inputChecked?.index ?? []);
  const tag = (i: number) => (strings[nodeName[i]] ?? '').toUpperCase();
  const attribute = (i: number, wanted: string) => {
    const pairs = doc.nodes.attributes?.[i] ?? [];
    for (let j = 0; j + 1 < pairs.length; j += 2) if (strings[pairs[j]] === wanted) return strings[pairs[j + 1]];
    return undefined;
  };
  const labelFor = new Map<string, number>();
  nodeName.forEach((_, i) => {
    const target = tag(i) === 'LABEL' ? attribute(i, 'for') : undefined;
    if (target) labelFor.set(target, i);
  });
  nodeName.forEach((_, i) => {
    if (tag(i) !== 'INPUT') return;
    const type = attribute(i, 'type')?.toLowerCase();
    if (type !== 'checkbox' && type !== 'radio') return;
    const box = nodes.get(backendNodeId[i]);
    if (box && box.width > 0 && box.height > 0) return;
    const id = attribute(i, 'id');
    let label = id ? labelFor.get(id) : undefined;
    for (let p = parents[i]; label === undefined && p !== undefined && p >= 0; p = parents[p]) {
      if (tag(p) === 'LABEL') label = p;
    }
    const labelBox = label !== undefined ? nodes.get(backendNodeId[label]) : undefined;
    if (labelBox) labelBox.attributes.checked = String(checked.has(i));
  });
}

/** What an icon can say about a control, in the words pages use for it in class names, test ids and sprite links. */
const ICON_WORDS = /(?:^|[^a-z])(search|magnif[a-z]*|close|dismiss|menu|hamburger|cart|basket|bag|account|profile|filters?|sort|play|pause|mute|fullscreen|next|prev(?:ious)?|back|forward|arrow-?(?:left|right|up|down)|chevron-?(?:left|right|up|down)|caret-?(?:left|right|up|down)|delete|trash|remove|edit|pencil|share|heart|wishlist|favou?rites?|bookmark|settings|gear|calendar|download|upload|print|copy|plus|minus|refresh|undo|redo|zoom-?(?:in|out)|info|help|home|bell|location|expand|collapse|ellipsis|kebab)(?![a-z])/i;
const ICON_ATTRIBUTES = new Set(['class', 'id', 'data-icon', 'data-testid', 'data-test', 'href', 'xlink:href', 'src']);
/** How far above its icon a control usually sits: button > span > svg > use. */
const ICON_DEPTH = 4;

/**
 * Notes on a control what its icon is called in the page's own markup. A button that is only an icon and has no accessible
 * name read as `<button />`: 52 of 122 live runs met some, and 2 of 1096 actions used one.
 */
function labelIcons(doc: SnapshotDocument, strings: string[], nodes: Map<number, NodeLayout>): void {
  const backendNodeId = doc.nodes.backendNodeId ?? [];
  const parents = doc.nodes.parentIndex ?? [];
  const words = new Map<number, string | null>();
  const wordIn = (value: number): string | null => {
    let word = words.get(value);
    if (word === undefined) {
      // A picture's address names it at its end; class names and ids are short.
      const text = (strings[value] ?? '').slice(-200).replace(/([a-z])([A-Z])/g, '$1-$2');
      word = ICON_WORDS.exec(text)?.[1].toLowerCase() ?? null;
      words.set(value, word);
    }
    return word;
  };
  (doc.nodes.attributes ?? []).forEach((pairs, i) => {
    for (let j = 0; j + 1 < pairs.length; j += 2) {
      const name = strings[pairs[j]];
      if (!ICON_ATTRIBUTES.has(name)) continue;
      // A link's own address is shown already.
      if (name === 'href' && !(strings[pairs[j + 1]] ?? '').includes('#')) continue;
      const word = wordIn(pairs[j + 1]);
      if (!word) continue;
      for (let node: number | undefined = i, up = 0; node !== undefined && node >= 0 && up < ICON_DEPTH; node = parents[node], up++) {
        const box = nodes.get(backendNodeId[node]);
        if (box && !box.attributes.icon) box.attributes.icon = word;
      }
      return;
    }
  });
}

/** Names a layer on top of an element by what it is, falling back to the first named thing it holds. */
/** How different two colours must look to count: a hovered item is tinted a little, a chosen one is drawn apart. */
const DISTINCT_COLOR = 90;
const WHITE = [255, 255, 255];
/** A computed colour as RGB, or null for one that is mostly see-through. */
function solidColor(value: string | undefined): number[] | null {
  const parts = /^rgba?\(([^)]+)\)$/.exec(value ?? '')?.[1].split(/[\s,/]+/).map(Number);
  return parts && parts.length >= 3 && (parts[3] ?? 1) >= 0.5 ? parts.slice(0, 3) : null;
}
const colorGap = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * Marks the one of three or more sibling controls that the page draws apart from the rest (filled, bold, another text
 * colour). Many sites show the chosen tab, chip or day by its style alone: 12 of 24 live sites did, and a chip already
 * chosen was pressed again, which switched its filter off.
 */
function markHighlighted(doc: SnapshotDocument, strings: string[], nodes: Map<number, NodeLayout>): void {
  const names = doc.nodes.nodeName ?? [];
  const types = doc.nodes.nodeType ?? [];
  const ids = doc.nodes.backendNodeId ?? [];
  const parents = doc.nodes.parentIndex ?? [];
  const firstBox = new Map<number, number>();
  doc.layout.nodeIndex.forEach((node, i) => {
    if (!firstBox.has(node)) firstBox.set(node, i);
  });
  const style = (node: number, which: number) => strings[doc.layout.styles?.[firstBox.get(node) ?? -1]?.[which] ?? -1];
  // Bottom up: how many controls each element holds, how much text, and the first text in it.
  const controls: number[] = [];
  const length: number[] = [];
  const firstText: number[] = [];
  const children = new Map<number, number[]>();
  for (let node = names.length - 1; node >= 0; node--) {
    const parent = parents[node] ?? -1;
    if (types[node] === 3) {
      const text = (strings[doc.nodes.nodeValue?.[node] ?? -1] ?? '').trim();
      if (!text || parent < 0 || !firstBox.has(node)) continue;
      length[parent] = (length[parent] ?? 0) + text.length;
      firstText[parent] = parent;
      continue;
    }
    const layout = nodes.get(ids[node]);
    if (types[node] !== 1 || !layout) continue;
    if (layout.clickable || /^(a|button|summary)$/.test(layout.tagName)) controls[node] = 1;
    if (parent < 0) continue;
    controls[parent] = (controls[parent] ?? 0) + (controls[node] ?? 0);
    length[parent] = (length[parent] ?? 0) + (length[node] ?? 0);
    if (firstText[node] !== undefined) firstText[parent] = firstText[node];
    if (controls[node] === 1 && layout.tagName !== 'th' && layout.attributes.type !== 'submit' && length[node] > 0 && length[node] <= 40 && layout.attributes.disabled !== 'true') children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  for (const siblings of children.values()) {
    for (const name of new Set(siblings.map(node => names[node]))) {
      const items = siblings.filter(node => names[node] === name).map(node => {
        let background: number[] | null = null;
        const path: number[] = [];
        for (let at = firstText[node]; at >= 0; at = parents[at] ?? -1) {
          path.push(at);
          background ??= solidColor(style(at, STYLE.background));
          if (at === node) break;
        }
        return { path, background: background ?? WHITE, color: solidColor(style(firstText[node], STYLE.color)) ?? WHITE, weight: Number(style(firstText[node], STYLE.weight)) || 400 };
      });
      if (items.length < 3) continue;
      const apart = (a: (typeof items)[number], b: (typeof items)[number]) =>
        colorGap(a.background, b.background) > DISTINCT_COLOR || colorGap(a.color, b.color) > DISTINCT_COLOR || Math.abs(a.weight - b.weight) >= 200;
      // Compared with one of the common kind, so a menu of hundreds costs one pass.
      const common = items.find((item, i) => !apart(item, items[(i + 1) % items.length]));
      const odd = common ? items.filter(item => apart(item, common)) : [];
      if (odd.length !== 1) continue;
      for (const at of odd[0].path) {
        const layout = nodes.get(ids[at]);
        if (layout) layout.attributes.highlighted = 'true';
      }
    }
  }
}

function describeLayer(layer: AXNode | undefined, nodesById: Map<string, AXNode>): string {
  const queue = layer ? [layer] : [];
  let unnamed = '';
  for (let seen = 0; seen < 20 && queue.length; seen++) {
    const node = queue.shift()!;
    const role = String(node.role?.value ?? '');
    const name = String(node.name?.value ?? '').trim();
    const kind = UNNAMED_ROLES.has(role) || role === 'StaticText' ? '' : role;
    if (name) return [kind, name].filter(Boolean).join(' ').slice(0, 40);
    if (!unnamed) unnamed = kind;
    for (const id of node.childIds ?? []) {
      const child = nodesById.get(id);
      if (child) queue.push(child);
    }
  }
  return unnamed || 'another layer';
}

/** What a scroller's line says about the content outside it, e.g. "1 screen above, 2.5 screens below". */
function scrollNote({ above, below }: { above: number; below: number }): string {
  const screens = (value: number, where: string) => (value > 0 ? `${value} ${value === 1 ? 'screen' : 'screens'} ${where}` : '');
  return [screens(above, 'above'), screens(below, 'below')].filter(Boolean).join(', ');
}

function coordinates(x: number, y: number, width: number, height: number): CoordinateSet {
  return {
    topLeft: { x, y },
    topRight: { x: x + width, y },
    bottomLeft: { x, y: y + height },
    bottomRight: { x: x + width, y: y + height },
    center: { x: x + width / 2, y: y + height / 2 },
    width,
    height,
  };
}

/** The backendNodeIds an accessibility relation (controls, owns, activedescendant) points at. */
function relatedNodes(node: AXNode, relation: string): number[] {
  const property = node.properties?.find(candidate => candidate.name === relation);
  const related = (property?.value as { relatedNodes?: Array<{ backendDOMNodeId?: number }> } | undefined)?.relatedNodes ?? [];
  return related.map(target => target.backendDOMNodeId).filter((id): id is number => id !== undefined);
}

/**
 * What a virtualized grid or list holds beyond the rows it rendered, from the totals ARIA carries for exactly this
 * ("rows 1-20 of 500"). The accessibility tree has neither aria-rowcount nor aria-setsize, so both come from the
 * layout snapshot's attributes.
 */
function virtualTotal(element: DOMElementNode): string | null {
  const number = (node: DOMElementNode, attribute: string) => Number(node.attributes[attribute] ?? NaN);
  const rowCount = number(element, 'aria-rowcount');
  const rows: number[] = [];
  const collect = (node: DOMElementNode): void => {
    for (const child of node.children) {
      if (!(child instanceof DOMElementNode) || Number.isFinite(number(child, 'aria-rowcount'))) continue;
      const index = number(child, 'aria-rowindex');
      if (Number.isFinite(index)) rows.push(index);
      collect(child);
    }
  };
  if (Number.isFinite(rowCount) && rowCount > 0) {
    collect(element);
    if (!rows.length || rowCount <= rows.length) return null;
    return `rows ${Math.min(...rows)}-${Math.max(...rows)} of ${rowCount}`;
  }
  const items = element.children.filter(
    (child): child is DOMElementNode => child instanceof DOMElementNode && Number.isFinite(number(child, 'aria-posinset')),
  );
  const size = items.length ? number(items[0], 'aria-setsize') : NaN;
  if (!Number.isFinite(size) || size <= items.length) return null;
  const positions = items.map(item => number(item, 'aria-posinset'));
  return `items ${Math.min(...positions)}-${Math.max(...positions)} of ${size}`;
}

/** Whether `ancestor` holds `node` in the element tree. */
function holds(ancestor: DOMElementNode, node: DOMElementNode): boolean {
  for (let parent: DOMElementNode | null = node; parent; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
}

function propertyMap(node: AXNode): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const property of node.properties ?? []) props[property.name] = property.value?.value;
  return props;
}

/** A same-site link as its path (shorter, and never cut mid-URL by the attribute limit); other links in full. */
function linkAddress(href: string, frameUrl?: string): string {
  try {
    const link = new URL(href);
    return frameUrl && new URL(frameUrl).origin === link.origin ? `${link.pathname}${link.search}${link.hash}` : href;
  } catch {
    return href;
  }
}

/** A native select with at most this many options lists their names; a longer one shows its option count. */
const MAX_LISTED_OPTIONS = 10;

/** The options under a native select's accessibility node, in order. */
function selectOptions(select: AXNode, nodesById: Map<string, AXNode>): Array<{ name: string; selected: boolean; disabled: boolean }> {
  const options: Array<{ name: string; selected: boolean; disabled: boolean }> = [];
  const seen = new Set<string>();
  const walk = (node: AXNode) => {
    for (const id of node.childIds ?? []) {
      const child = nodesById.get(id);
      if (!child || seen.has(id)) continue;
      seen.add(id);
      const role = String(child.role?.value ?? '');
      if (role === 'option' || role === 'MenuListOption') {
        options.push({ name: String(child.name?.value ?? '').trim(), selected: propertyMap(child).selected === true, disabled: propertyMap(child).disabled === true });
      } else {
        walk(child);
      }
    }
  };
  walk(select);
  return options;
}

/** "Skip to content" / "Skip navigation": a link to a fragment of the page it is on. */
export function isSkipLink(name: string, href: string, frameUrl?: string): boolean {
  if (!/^skip (to\b|navigation\b)/i.test(name.trim())) return false;
  try {
    const link = new URL(href);
    return Boolean(link.hash) && Boolean(frameUrl) && new URL(frameUrl!).href.split('#')[0] === link.href.split('#')[0];
  } catch {
    return false;
  }
}

/** A field whose value the model has no use for and must not be sent: card details and one-time codes. */
export const SECRET_AUTOCOMPLETE = /\b(cc-number|cc-csc|cc-exp(-month|-year)?|one-time-code)\b/i;
/** A password hint counts only on a field that names itself one: sites put "new-password" anywhere to stop autofill. */
export const PASSWORD_AUTOCOMPLETE = /\b(current|new)-password\b/i;
export const SECRET_LABEL = /\b(cvv|cvc|card[\s_-]?(number|no)|cc[\s_-]?num(ber)?|one[\s_-]?time[\s_-]?(code|password|passcode)|otp|(card )?security code)\b/i;
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
/** A field's name as words: "creditCardNumber" and "card_cvc" hide the word breaks the patterns look for. */
export const spokenName = (name: string): string => name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
// A list to choose from (an expiry month) types nothing secret, and without its options it cannot be used.
const holdsSecret = (role: string, name: string, attributes: Record<string, string> = {}, tagName?: string): boolean => {
  if (!FIELD_ROLES.has(role) || tagName === 'select') return false;
  const autocomplete = attributes.autocomplete ?? '';
  const names = spokenName(`${name} ${attributes.name ?? ''}`);
  return SECRET_AUTOCOMPLETE.test(autocomplete) || SECRET_LABEL.test(names) || (PASSWORD_AUTOCOMPLETE.test(autocomplete) && /pass/i.test(names));
};

function nodeAttributes(role: string, name: string, node: AXNode, props: Record<string, unknown>, layout?: NodeLayout, frameUrl?: string) {
  const attributes: Record<string, string> = { ...layout?.attributes };
  if (role) attributes.role = role;
  if (name) attributes['aria-label'] = name;
  const description = String(node.description?.value ?? '').trim();
  if (description) attributes['aria-description'] = description;
  if (node.value?.value !== undefined && node.value.value !== null) {
    const value = String(node.value.value);
    attributes.value = value && holdsSecret(role, name, layout?.attributes, layout?.tagName) ? `[hidden, ${value.length} characters]` : value;
  }
  for (const [property, value] of Object.entries(props)) {
    if (INTERNAL_PROPERTIES.has(property) || value === undefined || value === null || value === '') continue;
    // Relations (labelledby, controls, ...) point at other nodes; they are not values.
    if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
    if (property === 'url') {
      attributes.href = linkAddress(String(value), frameUrl);
      continue;
    }
    if ((value === false || value === 'false') && !STATE_PROPERTIES.has(property)) continue;
    attributes[`aria-${property.toLowerCase()}`] = String(value);
  }
  return attributes;
}

const NAMING = ['aria-label', 'title', 'placeholder', 'value', 'alt', 'name', 'icon', 'aria-description', 'href', 'options'];

/**
 * Names a tick box that has none after the text beside it: `[79] <input type="checkbox"> 33 (16)`, where the page never tied the
 * two together. Without it a click on "33" was refused as the wrong element, live, and the rest of a range could not be told.
 */
function nameTickBoxes(selectorMap: Map<number, DOMElementNode>): void {
  const isControl = (node: DOMBaseNode) => node instanceof DOMElementNode && node.highlightIndex !== null;
  const holdsControl = (node: DOMBaseNode): boolean => isControl(node) || (node instanceof DOMElementNode && node.children.some(holdsControl));
  const textOf = (node: DOMBaseNode): string => (node instanceof DOMTextNode ? node.text : node instanceof DOMElementNode ? node.children.map(textOf).join(' ') : '');
  for (const node of selectorMap.values()) {
    const { type, role } = node.attributes;
    if (!/^(checkbox|radio)$/.test(type ?? '') && !/^(checkbox|radio|switch)$/.test(role ?? '')) continue;
    if (node.getAllTextTillNextClickableElement(3).trim() || ['aria-label', 'title', 'aria-description'].some(key => node.attributes[key]?.trim())) continue;
    // What follows it up to the next control; when nothing does, what stands before it in a wrapper of its own.
    let at = node;
    let text = '';
    for (let level = 0; level < 3 && !text && at.parent; level++) {
      const siblings = at.parent.children;
      const i = siblings.indexOf(at);
      const next = siblings.slice(i + 1);
      const stop = next.findIndex(holdsControl);
      text = (stop < 0 ? next : next.slice(0, stop)).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
      if (!text && stop < 0 && !siblings.slice(0, i).some(holdsControl)) text = siblings.slice(0, i).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
      if (stop >= 0) break;
      at = at.parent;
    }
    if (text && text.length <= 60) node.attributes['aria-label'] = text;
  }
}

/**
 * Says where a control with no name of any kind is: `near="right of All"`. An arrow beside a row of ranges or a plus beside a
 * counter is known by its place alone, and half of 24 live sites had some; listed as `<button />` they were passed over.
 */
function placeUnnamed(selectorMap: Map<number, DOMElementNode>): void {
  const nameOf = (node: DOMElementNode) => (node.attributes['aria-label'] || node.getAllTextTillNextClickableElement(3)).replace(/\s+/g, ' ').trim();
  const shown = [...selectorMap.values()].filter(node => node.isInViewport && node.viewportCoordinates && !node.scrollOnly);
  const named = shown.map(node => ({ box: node.viewportCoordinates!, name: nameOf(node) })).filter(({ name }) => name && name.length <= 60);
  for (const node of shown) {
    if (nameOf(node) || NAMING.some(key => node.attributes[key]?.trim())) continue;
    const { center, width, height } = node.viewportCoordinates!;
    let best: { distance: number; text: string } | undefined;
    for (const { box, name } of named) {
      const x = center.x - box.center.x;
      const y = center.y - box.center.y;
      const gapX = Math.abs(x) - (width + box.width) / 2;
      const gapY = Math.abs(y) - (height + box.height) / 2;
      // Beside or above it, not across a corner, and near enough to belong together.
      if ((gapX > 0 && gapY > 0) || Math.max(gapX, gapY) > 120) continue;
      const side = gapX >= gapY ? (x > 0 ? 'right of' : 'left of') : y > 0 ? 'below' : 'above';
      // What is on the same line belongs together more than what is above or below it.
      const distance = Math.max(gapX, gapY) + (gapX >= gapY ? 0 : 40);
      if (!best || distance < best.distance) best = { distance, text: `${side} ${name.slice(0, 24)}` };
    }
    if (best) node.attributes.near = best.text;
  }
}

/**
 * Builds the element tree and selector map from per-frame accessibility trees.
 * Ignored nodes create nothing and their children attach to the nearest kept ancestor, so text under
 * ignored wrappers (html, body, most divs) stays in the tree. Interactive nodes are indexed 0..n-1 in
 * document order across frames.
 */
export function buildDomState(frames: FrameTree[], viewport: { width: number; height: number } | null): DOMState {
  const elementTree = new DOMElementNode({
    tagName: 'body',
    xpath: '',
    attributes: {},
    children: [],
    isVisible: true,
    isTopElement: true,
  });
  const selectorMap = new Map<number, DOMElementNode>();
  const keys = new Set(frames.map(frame => frame.key));
  const attached = new Set<string>();
  const main = frames.find(frame => !frame.parentKey || !keys.has(frame.parentKey));
  // Highlights are drawn in the main document, which scrolls with the page.
  const pageScrollX = main?.layout?.scrollX ?? 0;
  const pageScrollY = main?.layout?.scrollY ?? 0;

  const visitFrame = (tree: FrameTree, parent: DOMElementNode, offset: { x: number; y: number }): void => {
    attached.add(tree.key);
    const nodesById = new Map(tree.nodes.map(node => [node.nodeId, node]));
    const childFrames = frames.filter(frame => frame.parentKey === tree.key && frame.hostBackendNodeId !== undefined);
    const visited = new Set<string>();
    const scrollX = tree.layout?.scrollX ?? 0;
    const scrollY = tree.layout?.scrollY ?? 0;
    const byBackendId = new Map<number, AXNode>();
    for (const node of tree.nodes) {
      if (node.backendDOMNodeId !== undefined && !byBackendId.has(node.backendDOMNodeId)) byBackendId.set(node.backendDOMNodeId, node);
    }

    const built = new Map<number, DOMElementNode>();
    const pending: Array<{ field: DOMElementNode; popups: number[] }> = [];
    // Content the page put behind a modal or made inert is hidden on purpose, whatever else it is marked with.
    const modalOpen = tree.nodes.some(node =>
      node.ignoredReasons?.some(reason => reason.name === 'activeModalDialog' || reason.name.startsWith('inert')),
    );

    /** What the page paints over an element it lists, so the model closes that first instead of clicking through it. */
    const markCovered = (element: DOMElementNode): void => {
      if (!tree.layout || element.backendNodeId === undefined || !element.isInViewport) return;
      const layer = coveringLayer(tree.layout, element.backendNodeId);
      // A radio or checkbox laid over its own label or tile is the control itself: a click there chooses it.
      const over = layer === undefined ? undefined : tree.layout.nodes.get(layer);
      if (over?.tagName === 'input' && /^(checkbox|radio)$/.test(over.attributes.type ?? '')) return;
      if (layer !== undefined) element.attributes.covered = describeLayer(byBackendId.get(layer), nodesById);
    };

    /** Returns whether the subtree produced any text. */
    const visit = (node: AXNode, into: DOMElementNode, insideControl: boolean): boolean => {
      if (visited.has(node.nodeId)) return false;
      visited.add(node.nodeId);
      const role = String(node.role?.value ?? '');
      if (SKIPPED_ROLES.has(role)) return false;
      const name = String(node.name?.value ?? '').trim();
      // aria-hidden content is not for reading (decoration, the agent's own status overlay, content inert behind a modal).
      const hiddenByAria = Boolean(node.ignoredReasons?.some(reason => reason.name === 'ariaHiddenElement' || reason.name === 'ariaHiddenSubtree'));

      if (role === 'StaticText') {
        if (!name || hiddenByAria) return false;
        into.children.push(new DOMTextNode(name, true, into));
        return true;
      }

      const layout = node.backendDOMNodeId !== undefined ? tree.layout?.nodes.get(node.backendDOMNodeId) : undefined;
      const rect = layout && {
        x: offset.x + layout.x - scrollX,
        y: offset.y + layout.y - scrollY,
        width: layout.width,
        height: layout.height,
      };

      const visitChildren = (target: DOMElementNode, childrenInsideControl: boolean): boolean => {
        let text = false;
        for (const id of node.childIds ?? []) {
          const child = nodesById.get(id);
          if (child && visit(child, target, childrenInsideControl)) text = true;
        }
        for (const childFrame of childFrames) {
          if (childFrame.hostBackendNodeId === node.backendDOMNodeId && !attached.has(childFrame.key)) {
            visitFrame(childFrame, target, rect ? { x: rect.x, y: rect.y } : offset);
            text = true;
          }
        }
        return text;
      };

      // A control on screen that the page hid from the accessibility tree is ARIA misuse (a menu left aria-hidden
      // after opening), not content behind a modal: it is the only control there is, so it is kept. Decoration and
      // the agent's own overlay take no pointer events, which keeps them out.
      const hiddenButUsable = hiddenByAria && !modalOpen && layout !== undefined && !layout.noPointer && !layout.clipped;

      // The page made this element a pointer target: a listener of its own, a native click action, draggable=true.
      const listenerTarget = node.backendDOMNodeId !== undefined && Boolean(tree.pointerListeners?.has(node.backendDOMNodeId));
      const pageTarget =
        (!hiddenByAria || hiddenButUsable) &&
        Boolean(layout) &&
        // A node the tree ignored has no role left to go by, so a control kept from there is known by its tag.
        (layout?.attributes.draggable === 'true' ||
          Boolean(layout?.clickable) ||
          listenerTarget ||
          (hiddenButUsable && NATIVE_CONTROL_TAGS.has(layout?.tagName ?? '')));

      // A panel the page scrolls on its own: without a line of its own there is no index for `scroll {index}`, and a
      // live run scrolled the page eleven times for content that sat in one. Only the outermost one is listed.
      const scroller = !hiddenByAria && !insideControl && layout?.scroll !== undefined;

      // An ignored node creates nothing, unless the page made it a pointer target (an empty div with a handler).
      if (node.ignored && !pageTarget && !scroller) return visitChildren(into, insideControl);

      const props = propertyMap(node);
      // A keyboard skip link only moves focus within the page; listed, it was clicked as if it led somewhere.
      if (role === 'link' && isSkipLink(name, String(props.url ?? ''), tree.url)) return false;
      const interactive =
        INTERACTIVE_ROLES.has(role) ||
        (Boolean(props.editable) && props.focusable === true) ||
        (role === 'gridcell' && props.focusable === true);
      // Elements the page itself made pointer targets — a script click listener, a native click action, draggable="true" —
      // get an index too, unless a control already surrounds them or they are page-sized wrappers. So does a named image of
      // some size: hovering one can reveal content (a profile card with CSS-only hover, C5). Unnamed decorative images get
      // none, since indexing every picture only lengthens the element list.
      const namedImage = (role === 'image' || role === 'img') && Boolean(name) && Boolean(rect && rect.width >= 24 && rect.height >= 24);
      const pointerCandidate =
        !interactive &&
        !insideControl &&
        Boolean(layout && rect) &&
        (pageTarget || namedImage) &&
        rect!.width >= 8 &&
        rect!.height >= 8 &&
        (!viewport || rect!.width * rect!.height <= 0.5 * viewport.width * viewport.height);
      // A scroller that is not a control of its own is listed only so it can be scrolled: its line carries no text.
      const scrollOnly = scroller && !interactive;
      const coords = rect && coordinates(rect.x, rect.y, rect.width, rect.height);
      const pageCoords = rect && coordinates(rect.x + pageScrollX, rect.y + pageScrollY, rect.width, rect.height);
      const element = new DOMElementNode({
        tagName: layout?.tagName || ROLE_TAGS[role] || 'div',
        xpath: null,
        attributes: nodeAttributes(role, name, node, props, layout, tree.url),
        children: [],
        isVisible: true,
        isInteractive: interactive,
        isTopElement: true,
        // Without a layout box the position is unknown; never mark such an element offscreen.
        isInViewport:
          !rect || !viewport ||
          (rect.x + rect.width > 0 && rect.y + rect.height > 0 && rect.x < viewport.width && rect.y < viewport.height),
        highlightIndex: interactive || scrollOnly ? selectorMap.size : null,
        scrollOnly,
        viewportCoordinates: coords,
        pageCoordinates: pageCoords,
        cornerRadius: layout?.radius,
        parent: into,
        backendNodeId: node.backendDOMNodeId,
        frame: tree.frame,
        frameKey: tree.key,
      });
      if (interactive || scrollOnly) {
        selectorMap.set(selectorMap.size, element);
        markCovered(element);
      }
      if (node.backendDOMNodeId !== undefined) built.set(node.backendDOMNodeId, element);
      // A field's suggestions are usually portalled to the end of the document, far from the field in the element
      // list, and the model then acts on the wrong one. The list it controls is serialized under the field instead.
      if (role === 'combobox' || props.hasPopup === 'listbox') {
        const popups = [...relatedNodes(node, 'controls'), ...relatedNodes(node, 'owns')];
        if (popups.length) pending.push({ field: element, popups });
        const [activeId] = relatedNodes(node, 'activedescendant');
        const activeName = String((activeId === undefined ? undefined : byBackendId.get(activeId))?.name?.value ?? '').trim();
        if (activeName) element.attributes.active = activeName;
      }
      // Nothing of the element is on the page: it sits in a panel that is closed or scrolled past, and the step that
      // works is opening that panel, not a click the page would refuse for having no visible area.
      if (['aria-selected', 'aria-checked', 'aria-pressed', 'checked', 'aria-current'].some(state => (element.attributes[state] ?? 'false') !== 'false')) delete element.attributes.highlighted;
      if (layout?.clipped && (interactive || scrollOnly)) element.attributes.hidden = 'clipped';
      if (scroller && layout?.scroll) {
        element.attributes.scroll = scrollNote(layout.scroll);
        // A panel's wrapper role ("none", "generic") says nothing next to what it holds.
        if (UNNAMED_ROLES.has(role)) delete element.attributes.role;
      }
      into.children.push(element);

      // A native date or time input is one element too: its user-agent segments are spinbutton spans that take no text
      // (typing into one failed six times in a live run), while the input itself is set to a value in the format below.
      const inputType = layout?.tagName === 'input' ? layout.attributes.type : undefined;
      if (interactive && (DATE_ROLES.has(role) || (inputType !== undefined && inputType in DATE_FORMATS))) {
        if (!element.attributes.value) delete element.attributes.value;
        if (inputType) element.attributes.format = DATE_FORMATS[inputType];
        delete element.attributes.role;
        return false;
      }

      // A native <select> is one element: its options become a count (or their names when few), not one element each
      // (a country list listed 240). select_dropdown_option picks by visible text.
      const nativeSelect =
        interactive && (layout?.tagName === 'select' || (node.childIds ?? []).some(id => nodesById.get(id)?.role?.value === 'MenuListPopup'));
      if (nativeSelect) {
        const options = selectOptions(node, nodesById);
        // Every one of them: a list that takes several showed only the first as chosen.
        const selected = options.filter(option => option.selected).map(option => option.name).join(' | ');
        if (!element.attributes.value && selected) element.attributes.value = selected;
        element.attributes.options = options.length > MAX_LISTED_OPTIONS ? String(options.length) : options.map(option => `${option.name}${option.disabled ? ' (disabled)' : ''}`).join(' | ');
        return false;
      }

      const indexedBefore = selectorMap.size;
      // A field's typed value is also a text child of it.
      let hasText = holdsSecret(role, name, layout?.attributes, layout?.tagName) ? false : visitChildren(element, insideControl || interactive);
      // Stars drawn only with CSS say their rating as text, where the page shows them.
      // The stars themselves are icon-font glyphs (private-use characters, no letters or digits), so the test is whether
      // the element's text says anything, not whether it has text: live it was five glyphs and no rating.
      const rating = layout?.attributes['data-rating'];
      if (rating && !element.getAllTextTillNextClickableElement().replace(/[\s\uE000-\uF8FF]/g, '')) {
        element.children = [new DOMTextNode(`Rating: ${rating}`, true, element)];
        hasText = true;
      }
      // The accessibility tree drops the names and roles under aria-hidden, so a control kept from there says what it
      // holds instead.
      if (hiddenButUsable) {
        if (!hasText && !name && layout?.text) element.children.push(new DOMTextNode(layout.text, true, element));
        if (UNNAMED_ROLES.has(role)) delete element.attributes.role;
      }
      // A grid or list that renders a window onto a longer one says how long it is, so its rows are not read as all
      // there is (the answer "there are none" often rests on that).
      const total = virtualTotal(element);
      if (total) element.children.unshift(new DOMTextNode(total, true, element));
      // Only a leaf-most target: a clickable card that contains a real button keeps the button as the target.
      if (pointerCandidate && selectorMap.size === indexedBefore) {
        element.isInteractive = true;
        element.highlightIndex = selectorMap.size;
        selectorMap.set(selectorMap.size, element);
        if (layout?.clipped) element.attributes.hidden = 'clipped';
        markCovered(element);
      }
      // A named image, region or heading without text children shows its name as text; for interactive
      // nodes the name stays an attribute.
      // A table cell is named after what it holds: one that holds only a control would say the control's label twice.
      const saidByControl = (isCell(element) || role === 'row') && selectorMap.size > indexedBefore;
      if (!interactive && name && !hasText && !UNNAMED_ROLES.has(role) && !saidByControl) {
        element.children.unshift(new DOMTextNode(name, true, element));
        return true;
      }
      return hasText;
    };

    const root = tree.nodes.find(node => !node.parentId || !nodesById.has(node.parentId));
    if (root) visit(root, parent, false);

    for (const { field, popups } of pending) {
      for (const id of popups) {
        const popup = built.get(id);
        // Moving a field's own ancestor, or something already inside it, would cut the tree.
        if (!popup || !popup.parent || !field.parent || popup === field || holds(popup, field) || holds(field, popup)) continue;
        popup.parent.children.splice(popup.parent.children.indexOf(popup), 1);
        popup.parent = field.parent;
        field.parent.children.splice(field.parent.children.indexOf(field) + 1, 0, popup);
      }
    }
  };

  if (main) visitFrame(main, elementTree, { x: 0, y: 0 });
  // Frames whose owner element was not found still belong to the page.
  for (const frame of frames) {
    if (!attached.has(frame.key)) visitFrame(frame, elementTree, { x: 0, y: 0 });
  }
  nameTickBoxes(selectorMap);
  placeUnnamed(selectorMap);
  return { elementTree, selectorMap };
}

// ponytail: frame.client and frame._id are puppeteer internals (pinned 24.31.0); replace with a public
// per-frame session API if puppeteer adds one.
type FrameInternals = { client: CDPSession; _id: string };
const internals = (frame: Frame) => frame as unknown as FrameInternals;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Elements in the frame with pointer listeners of their own: one call for the whole subtree, shadow roots included. */
async function readPointerListeners(frame: Frame, timeoutMs: number): Promise<Set<number>> {
  try {
    const documentHandle = await withTimeout(frame.evaluateHandle(() => document), timeoutMs);
    try {
      const objectId = documentHandle.remoteObject().objectId;
      if (!objectId) return new Set();
      const { listeners } = await withTimeout(
        internals(frame).client.send('DOMDebugger.getEventListeners', { objectId, depth: -1, pierce: true }),
        timeoutMs,
      );
      return new Set(
        listeners
          .filter(listener => POINTER_EVENTS.has(listener.type) && listener.backendNodeId !== undefined)
          .map(listener => listener.backendNodeId as number),
      );
    } finally {
      await documentHandle.dispose().catch(() => undefined);
    }
  } catch (error) {
    logger.warning(`Pointer listeners unavailable for ${frame.url()}: ${error instanceof Error ? error.message : String(error)}`);
    return new Set();
  }
}

/**
 * A read of the main document, asked for a second time when the first has not answered in FRAME_TIMEOUT_MS: either may
 * be the one that returns. The first can be lost with a document that was replaced meanwhile, but on a very large page it is
 * only slow, and dropping it made the page answer twice before the agent saw anything.
 */
async function readTwice<T>(read: () => Promise<T | null>): Promise<T | null> {
  const first = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([first, new Promise<null>(resolve => (timer = setTimeout(() => resolve(null), FRAME_TIMEOUT_MS)))]);
  clearTimeout(timer);
  if (early) return early;
  logger.warning(`Main document not read yet; asking again, up to ${LARGE_PAGE_TIMEOUT_MS}ms`);
  const answered = (attempt: Promise<T | null>) => attempt.then(result => result ?? Promise.reject(new Error('not read')));
  return Promise.any([answered(first), answered(read())]).catch(() => null);
}

async function readFrame(frame: Frame, timeoutMs = FRAME_TIMEOUT_MS): Promise<FrameTree | null> {
  const { client, _id: key } = internals(frame);
  const parent = frame.parentFrame();
  try {
    // A frame with no address yet has no document to ask for listeners; its tree answers, a script in it never does.
    const listeners = frame.url() ? readPointerListeners(frame, timeoutMs) : Promise.resolve(new Set<number>());
    const [tree, hostBackendNodeId] = await Promise.all([
      withTimeout(client.send('Accessibility.getFullAXTree', { frameId: key }), timeoutMs),
      parent
        ? withTimeout(internals(parent).client.send('DOM.getFrameOwner', { frameId: key }), timeoutMs).then(
          owner => owner.backendNodeId,
          () => undefined,
        )
        : undefined,
    ]);
    // The listeners only add to the tree: once it is here they are not given a large page's whole time.
    const pointerListeners = await withTimeout(listeners, FRAME_TIMEOUT_MS).catch(() => new Set<number>());
    return {
      key,
      parentKey: parent ? internals(parent)._id : undefined,
      url: frame.url(),
      hostBackendNodeId,
      nodes: tree.nodes as unknown as AXNode[],
      pointerListeners,
      frame,
    };
  } catch (error) {
    logger.warning(`Skipping frame ${frame.url()}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function readLayouts(sessions: CDPSession[], scale: number, timeoutMs = FRAME_TIMEOUT_MS): Promise<Map<string, DocumentLayout>> {
  const layouts = new Map<string, DocumentLayout>();
  await Promise.all(
    sessions.map(async client => {
      try {
        const snapshot = await withTimeout(
          client.send('DOMSnapshot.captureSnapshot', { computedStyles: [...SNAPSHOT_STYLES], includeDOMRects: true, includePaintOrder: true }),
          timeoutMs,
        );
        for (const doc of snapshot.documents) {
          layouts.set(snapshot.strings[doc.frameId], documentLayout(doc as unknown as SnapshotDocument, snapshot.strings, scale));
        }
      } catch (error) {
        logger.warning(`Layout snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  return layouts;
}

/** Reads every attached frame of the page into one DOMState. */
export async function getAXTreeState(page: PuppeteerPage): Promise<DOMState> {
  const frames = page.frames().filter(frame => !frame.detached);
  const mainClient = internals(page.mainFrame()).client;
  const metrics = await withTimeout(mainClient.send('Page.getLayoutMetrics'), FRAME_TIMEOUT_MS).catch(() => null);
  const viewport = metrics && { width: metrics.cssVisualViewport.clientWidth, height: metrics.cssVisualViewport.clientHeight };
  // Device pixels per CSS pixel (display scaling, zoom): layout snapshots report device pixels.
  const ratio = metrics ? metrics.visualViewport.clientWidth / metrics.cssVisualViewport.clientWidth : 1;
  const scale = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const main = page.mainFrame();
  const mainKey = internals(main)._id;
  const otherSessions = [...new Set(frames.map(frame => internals(frame).client))].filter(client => client !== mainClient);
  // A very large document can take longer than one frame's budget (a live read timed out on every step and the model,
  // told the page was empty, kept leaving it), so the main document is given longer.
  const mainLayouts = readTwice(async () => {
    const read = await readLayouts([mainClient], scale, LARGE_PAGE_TIMEOUT_MS);
    return read.has(mainKey) ? read : null;
  });
  const [trees, layouts] = await Promise.all([
    Promise.all(frames.map(frame => (frame === main ? readTwice(() => readFrame(main, LARGE_PAGE_TIMEOUT_MS)) : readFrame(frame)))),
    readLayouts(otherSessions, scale),
  ]);
  // A tree without its layout is still worth reading, so a slow layout does not hold it for the whole of that time.
  const painted = await withTimeout(mainLayouts, FRAME_TIMEOUT_MS).catch(() => null);
  for (const [key, layout] of painted ?? []) layouts.set(key, layout);
  const mainIndex = frames.indexOf(main);
  const available = trees.filter((tree): tree is FrameTree => tree !== null);
  for (const tree of available) tree.layout = layouts.get(tree.key);
  const state = buildDomState(available, viewport);
  if (mainIndex >= 0 && !trees[mainIndex]) state.unreadable = true;
  logger.info(`${state.selectorMap.size} interactive elements from ${available.length}/${frames.length} frames`);
  return state;
}
