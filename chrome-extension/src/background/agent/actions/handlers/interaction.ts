import { elementName } from '../../agents/navigator/presence';
import { ActionResult } from '@src/background/agent/types';
import type {
  applyFilterActionSchema,
  clickElementActionSchema,
  fillFormActionSchema,
  handleDialogActionSchema,
  inputTextActionSchema,
  selectDropdownOptionActionSchema,
  uploadFileActionSchema,
} from '../schemas';
import { commitTarget, currentIndexFor, samePaddedNumber } from '../../validation/service';
import { PANEL_APPLY, controlName } from '../../validation/done-evidence';
import type { z } from 'zod';
import { t } from '@extension/i18n';
import { Actors, ExecutionState } from '../../event/types';
import { BaseHandler, unescapeNewlines } from './base';
import { OWN_ACTION_NOTE } from '../../messages/utils';
import type Page from '@src/background/browser/page';
import type { MouseOutcome } from '@src/background/browser/page';
import { closeOption } from '@src/background/browser/util';
import type { DOMElementNode } from '@src/background/browser/dom/views';
import { registerSecret } from '@src/background/trace';

function describe(node: DOMElementNode): string {
  return node.getAllTextTillNextClickableElement(2) || node.attributes['aria-label'] || node.tagName || 'element';
}

/** Whether an element is a two-state control: a checkbox, a switch or a radio button. */
function isToggle(node: DOMElementNode): boolean {
  const { role = '', type = '' } = node.attributes;
  return ['checkbox', 'switch', 'radio'].includes(role) || ['checkbox', 'radio'].includes(type.toLowerCase());
}

/** Whether a toggle is on, as the accessibility tree reports it; null when the element does not say. */
function toggleState(node: DOMElementNode): boolean | null {
  const { attributes: a } = node;
  const value = a['aria-checked'] ?? a.checked;
  return value === 'true' || value === '' ? true : value === 'false' ? false : null;
}

/**
 * What the model reads back about its own action. The side panel keeps its wording; the model gets a note in its
 * own voice, because "Clicked button with index 2: Remove" was reported as the page's message (C7, C13).
 */
function ownAction(text: string): string {
  return `${text}${OWN_ACTION_NOTE}`;
}

export class InteractionHandler extends BaseHandler {
  /**
   * The current page and the element at `index` in its current read. The navigator has already mapped the
   * index the model chose (from the page in its prompt) onto that read.
   */
  private async resolveIndex(index: number): Promise<{ page: Page; node: DOMElementNode }> {
    const page = await this.context.browserContext.getCurrentPage();
    const node = (await page.getCurrentState()).selectorMap.get(index);
    if (!node) {
      throw new Error(t('act_errors_elementNotExist', [index.toString()]));
    }
    return { page, node };
  }

  /** Finds the element, and tells the user what is about to happen to it by the name it has on the page. */
  private async startOn(index: number, say: (name: string) => string): Promise<{ page: Page; node: DOMElementNode }> {
    const tell = (name: string) => this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, say(name ? `“${name.slice(0, 60)}”` : t('act_unnamed')));
    const found = await this.resolveIndex(index).catch(error => {
      tell('');
      throw error;
    });
    tell(elementName(found.node));
    return found;
  }

  /** A tab that appeared and was opened by this page: one the person or another worker opened meanwhile is not this click's. */
  private async openedFrom(page: Page, tabsBefore: Set<number>): Promise<number | undefined> {
    const { browserContext } = this.context;
    for (const id of await browserContext.getAllTabIds()) {
      if (tabsBefore.has(id)) continue;
      const tab = await browserContext.browser.getTab(id).catch(() => null);
      if (tab?.openerTabId === page.tabId) return id;
    }
    return undefined;
  }

  /** What a pointer action caused beyond the page itself: a dialog, a file chooser, a new tab (which becomes current). */
  private async describeOutcome(outcome: MouseOutcome, tabsBefore: Set<number>, page: Page): Promise<string> {
    const notes: string[] = [];
    if (outcome.closedPopup) notes.push(`A pop-up lay over it and was closed first: "${outcome.closedPopup}".`);
    if (outcome.unseen) notes.push('It has no visible area on the page, so it was pressed the way a screen reader does; check that the page changed.');
    if (outcome.dialog) {
      notes.push(`It opened a JavaScript ${outcome.dialog.type} dialog: "${outcome.dialog.message}". Call handle_dialog to answer it.`);
    }
    if (outcome.fileChooser) {
      notes.push('A file chooser opened: call upload_file on this element with a file the user attached (ask_human for the file when none is).');
    }
    if (!outcome.dialog) {
      // The gesture watched for the tab it opened and waited for it; the tab list is the fallback for one that arrived
      // by another route. Either way the agent follows it: work left behind in the old tab is work on the wrong page.
      const newTabId = outcome.newTabId ?? (await this.openedFrom(page, tabsBefore));
      if (newTabId !== undefined) {
        notes.push(t('act_click_newTabOpened'));
        await this.context.browserContext.switchTab(newTabId);
      }
    }
    return notes.length ? ` ${notes.join(' ')}` : '';
  }

  private async pointerAction(
    index: number,
    startMessage: (name: string) => string,
    act: (page: Page, node: DOMElementNode) => Promise<MouseOutcome>,
    okMessage: (node: DOMElementNode) => string,
    verb: string,
  ): Promise<ActionResult> {
    const { page, node } = await this.startOn(index, startMessage);
    const tabsBefore = await this.context.browserContext.getAllTabIds();
    const outcome = await act(page, node);
    const extra = await this.describeOutcome(outcome, tabsBefore, page);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, okMessage(node) + extra);
    return new ActionResult({ extractedContent: ownAction(`You ${verb} [${index}] "${describe(node)}"`) + extra, includeInMemory: true });
  }

  /** One pointer verb: a click, or the gesture an option names (double, right, hover, drag and drop). */
  async handleClickElement(input: z.infer<typeof clickElementActionSchema.schema>): Promise<ActionResult> {
    if (input.drop_on !== undefined) return this.dragOnto(input.index, input.drop_on);
    if (input.desired_state) {
      const settled = await this.alreadyInState(input.index, input.desired_state);
      if (settled) return settled;
    }
    if (input.hover) {
      return this.pointerAction(
        input.index,
        name => t('act_hover_start', [name]),
        (page, node) => page.hoverNode(node),
        node => `Hovered over element ${input.index}: ${describe(node)}`,
        'hovered over',
      );
    }
    if (input.right) {
      return this.pointerAction(
        input.index,
        name => t('act_rightClick_start', [name]),
        (page, node) => page.rightClickNode(node),
        node => `Right clicked element ${input.index}: ${describe(node)}`,
        'right-clicked',
      );
    }
    return this.pointerAction(
      input.index,
      name => t('act_click_start', [name]),
      (page, node) => page.clickNode(node, input.double ? 2 : 1),
      node => t('act_click_ok', [input.index.toString(), describe(node)]),
      input.double ? 'double-clicked' : 'clicked',
    );
  }

  async handleUploadFile(input: z.infer<typeof uploadFileActionSchema.schema>): Promise<ActionResult> {
    const file = this.context.files.get(input.file);
    if (!file) {
      const names = [...this.context.files.keys()];
      throw new Error(
        names.length > 0
          ? `No attached file is named "${input.file}"; the user attached: ${names.join(', ')}.`
          : 'The user has not attached a file. Ask the user (ask_human) to attach it in the side panel.',
      );
    }
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('act_upload', [input.file]));
    const { page, node } = await this.resolveIndex(input.index);
    const how = await page.uploadFile(node, { name: input.file, ...file });
    const kb = Math.max(1, Math.round((file.data.length * 3) / 4 / 1024));
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, `Uploaded ${input.file}`);
    return new ActionResult({
      extractedContent: ownAction(`You uploaded ${input.file} (${kb} KB) to [${input.index}] "${describe(node)}" ${how}`),
      includeInMemory: true,
    });
  }

  /**
   * A checkbox, switch or radio the call asked for a state that it already has: clicking it would turn it off, which
   * is the opposite of what was asked. The result says so and counts as done, so the step is not spent and not undone.
   */
  private async alreadyInState(index: number, desired: 'checked' | 'unchecked'): Promise<ActionResult | null> {
    const { node } = await this.resolveIndex(index);
    if (!isToggle(node)) return null;
    const state = toggleState(node);
    if (state === null || state !== (desired === 'checked')) return null;
    const msg = `[${index}] "${describe(node)}" is already ${desired}; it was left as it is, because clicking it would turn it ${desired === 'checked' ? 'off' : 'on'}.`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({
      extractedContent: msg,
      includeInMemory: true,
      evidence: [{ kind: 'target_state', passed: true, message: msg, after: { checked: state } }],
    });
  }

  private async dragOnto(index: number, targetIndex: number): Promise<ActionResult> {
    const { page, node } = await this.startOn(index, name => t('act_drag_start', [name]));
    const { node: target } = await this.resolveIndex(targetIndex);
    await page.dragNode(node, target);
    const msg = `Dragged element ${index} (${describe(node)}) onto element ${targetIndex} (${describe(target)})`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({
      extractedContent: ownAction(`You dragged [${index}] "${describe(node)}" onto [${targetIndex}] "${describe(target)}"`),
      includeInMemory: true,
    });
  }

  async handleInputText(input: z.infer<typeof inputTextActionSchema.schema>): Promise<ActionResult> {
    const { page, node } = await this.startOn(input.index, name => t('act_inputText_start', [name]));
    // Only a box that holds several lines gets escaped line breaks turned into real ones; a one-line field keeps the text.
    const attrs = node.attributes ?? {};
    const multiline = /^textarea$/i.test(node.tagName ?? '') || (attrs.contenteditable !== undefined && attrs.contenteditable !== 'false') || attrs['aria-multiline'] === 'true';
    if (multiline) input = { ...input, text: unescapeNewlines(input.text) };
    const outcome = await page.inputTextNode(node, input.text);
    if (outcome.secret) registerSecret(input.text);
    // The value is read back before Enter: a submitted field is often cleared.
    if (input.submit) await page.sendKeys('Enter', node);
    // A password never leaves the page again: messages show its length only.
    const shown = outcome.secret ? '•'.repeat(input.text.length) : input.text;
    const msg = t('act_inputText_ok', [shown, input.index.toString()]);
    const matched = outcome.matched || samePaddedNumber(input.text, outcome.actual);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({
      extractedContent: ownAction(`You typed "${shown}" into [${input.index}]${input.submit ? ' and pressed Enter' : ''}`),
      includeInMemory: true,
      evidence: [
        {
          kind: 'target_value',
          passed: matched,
          message: matched ? 'The field contains the typed text.' : 'The field shows a different value than the typed text.',
          before: { expectedLength: input.text.length },
          after: outcome.secret
            ? { actualLength: outcome.actualLength }
            : { actualLength: outcome.actualLength, actual: outcome.actual?.slice(0, 80) },
        },
      ],
    });
  }

  /**
   * A whole form in one call and one page read. Each field of a form was a step of its own, with the element list re-sent
   * for every one of them; the values are known before the first is typed, so they cost one observation together.
   * Every index is resolved before anything is typed: a form half filled from a stale index is worse than one not filled.
   */
  async handleFillForm(input: z.infer<typeof fillFormActionSchema.schema>): Promise<ActionResult> {
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('act_fillFields', [String(input.fields.length)]));
    const page = await this.context.browserContext.getCurrentPage();
    const state = await this.context.browserContext.getCachedState();
    const shown = this.context.promptIndexes;

    const targets: Array<{ index: number; value: string; node: DOMElementNode }> = [];
    const problems: string[] = [];
    for (const field of input.fields) {
      if (shown && !shown.has(field.index)) {
        problems.push(`[${field.index}] is not in the element list you were given`);
        continue;
      }
      const current = currentIndexFor(this.context.promptState, state, field.index);
      const node = current === null ? undefined : state.selectorMap.get(current);
      if (!node) problems.push(`[${field.index}] is not on the current page`);
      else targets.push({ index: field.index, value: field.value, node });
    }
    if (problems.length > 0) {
      const msg = `Nothing was typed: ${problems.join('; ')}. Re-read the page and fill the form with indexes from the current element list.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, msg);
      return new ActionResult({ error: msg, includeInMemory: true });
    }

    const filled: string[] = [];
    let allMatched = true;
    let left = '';
    let moved = false;
    for (const [position, target] of targets.entries()) {
      const before = page.url();
      // A radio, checkbox or switch is set by clicking it to the state asked for ("checked", "yes", its label: on;
      // "unchecked", "no", "off": off). Typing into it replaced its value with "checked" and the form sent that (live T17).
      if (isToggle(target.node)) {
        const value = target.value.trim().toLowerCase();
        const label = describe(target.node).replace(/\s+/g, ' ').trim().toLowerCase();
        // "No" given to the radio called "No" (or "No, thanks") chooses it; given to any other control it means off.
        const isRadio = target.node.attributes.role === 'radio' || target.node.attributes.type === 'radio';
        const byLabel = value !== '' && (label === value || (isRadio && label.startsWith(value) && !/^\w/.test(label.slice(value.length))));
        const wantOn = byLabel || !/^(false|no|off|unchecked|unselected|0)$/.test(value);
        const isOn = toggleState(target.node);
        if (isOn !== wantOn) await page.clickNode(target.node, 1);
        filled.push(`[${target.index}] ${wantOn ? 'checked' : 'unchecked'}`);
        continue;
      }
      const outcome = await page.inputTextNode(target.node, target.value);
      if (outcome.secret) registerSecret(target.value);
      const shownValue = outcome.secret ? '•'.repeat(target.value.length) : target.value;
      const matched = outcome.matched || samePaddedNumber(target.value, outcome.actual);
      allMatched &&= matched;
      filled.push(
        matched
          ? `[${target.index}] "${shownValue}"`
          : `[${target.index}] shows "${outcome.secret ? '•'.repeat(outcome.actualLength ?? 0) : (outcome.actual ?? '').slice(0, 60)}" instead of "${shownValue}"`,
      );
      if (page.url() !== before) {
        const rest = targets.slice(position + 1);
        if (rest.length > 0) left = ` The page left ${before}, so ${rest.map(field => `[${field.index}]`).join(', ')} ${rest.length === 1 ? 'was' : 'were'} not filled; re-read the page before filling the rest.`;
        moved = true;
        break;
      }
    }

    // Enter in the last field, a checkbox included, is the form's own submit; it is gated like input_text with submit.
    const submitted = !!input.submit && !moved;
    if (submitted) await page.sendKeys('Enter', targets.at(-1)!.node);

    const msg = `Filled ${filled.join(', ')}${submitted ? ' and pressed Enter' : ''}.${left}`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({
      extractedContent: ownAction(`You filled ${filled.join(', ')}${submitted ? ' and pressed Enter' : ''}`) + left,
      includeInMemory: true,
      evidence: [
        {
          kind: 'target_value',
          passed: allMatched && !left,
          message: allMatched ? 'Every field contains the typed text.' : 'A field shows a different value than the typed text.',
          after: { actual: filled.join(', ').slice(0, 200) },
        },
      ],
    });
  }

  async handleSelectDropdownOption(input: z.infer<typeof selectDropdownOptionActionSchema.schema>): Promise<ActionResult> {
    const { page, node } = await this.startOn(input.index, name => t('act_selectDropdownOption_start', [input.text, name]));
    const outcome = await page.selectOption(node, input.text);
    if (!outcome.selected) {
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, outcome.message);
      return new ActionResult({ error: outcome.message, includeInMemory: true });
    }
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, outcome.message);
    return new ActionResult({
      extractedContent: outcome.message,
      includeInMemory: true,
      evidence: [{ kind: 'selection', passed: outcome.confirmed, message: outcome.message }],
    });
  }

  /**
   * One filter set from end to end: open its section, pick the choice, press that panel's Apply, and read back what the page
   * shows. Live, the clicks of this were left half done again and again: the section opened and nothing ticked, or the box
   * ticked and Apply never pressed. Every press passes the same gate as a click: what may order, pay or send is not pressed.
   */
  async handleApplyFilter(input: z.infer<typeof applyFilterActionSchema.schema>): Promise<ActionResult> {
    const { page, node: given } = await this.startOn(input.index, name => t('act_filterBy', [name, input.choice]));
    const choice = input.choice.trim();
    // The words beside a list instead of the list itself (the W3C's own example puts the name in a plain box).
    const lists = (item: DOMElementNode) => item.tagName?.toLowerCase() === 'select' || /^(?:combobox|listbox)$/.test(item.attributes.role ?? '');
    const called = describe(given).trim().toLowerCase();
    const beside = lists(given) || given.attributes['aria-expanded'] !== undefined || isToggle(given) || !called
      ? []
      : [...(await page.getCurrentState()).selectorMap.values()].filter(item => lists(item) && item.attributes['aria-label']?.trim().toLowerCase() === called);
    const node = beside.length === 1 ? beside[0] : given;
    const url = page.url();
    const finish = (message: string, passed: boolean) => {
      this.context.emitEvent(Actors.NAVIGATOR, passed ? ExecutionState.ACT_OK : ExecutionState.ACT_FAIL, message);
      return new ActionResult({ extractedContent: message, includeInMemory: true, evidence: [{ kind: 'selection', passed, message }] });
    };
    // Nothing was chosen: an error, so that the step is not told of as a choice the page has yet to show.
    const missing = (message: string) => {
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, message);
      return new ActionResult({ error: message, includeInMemory: true });
    };
    if (lists(node)) {
      const outcome = await page.selectOption(node, choice);
      return outcome.selected ? finish(outcome.message, outcome.confirmed) : missing(outcome.message);
    }
    const press = async (target: DOMElementNode) => {
      if (this.context.stopped) throw new Error('The task was stopped.');
      const form = await page.formCommitInfo(target);
      if (commitTarget('click_element', { commits: 'none' }, page.url(), target, form)) throw new Error(`"${describe(target)}" may order, pay or send something, so it is not a filter. If it is what the task needs, use click_element.`);
      const tabsBefore = await this.context.browserContext.getAllTabIds();
      const outcome = await page.clickNode(target, 1);
      const extra = await this.describeOutcome(outcome, tabsBefore, page);
      // A dialog, a chooser or a new tab is no filter: the model decides what comes next.
      if (outcome.dialog || outcome.fileChooser || (await this.context.browserContext.getCurrentPage()) !== page) throw new Error(`"${describe(target)}" was pressed, and it did not work as a filter.${extra}`);
      return page.getState(false);
    };
    const name = (item: DOMElementNode) => (item.attributes['aria-label'] || describe(item)).replace(/\s+/g, ' ').trim();
    const before = new Set([...(await page.getCurrentState()).selectorMap.values()].map(item => item.backendNodeId));
    const filter = input.filter?.trim() || name(node);
    let state = await page.getCurrentState();
    let option: DOMElementNode | undefined = isToggle(node) ? node : undefined;
    let fresh: DOMElementNode[] = [];
    // The words as given come first: a number at the end may be a count ("Permanent (12)") or the choice itself ("Under 25").
    const wanted = choice.toLowerCase();
    const uncounted = (item: DOMElementNode) => name(item).replace(/\s*\([\d,.]+\+?\)$/, '');
    const above = (item: DOMElementNode) => {
      const boxes: DOMElementNode[] = [];
      for (let up = item.parent; up; up = up.parent) boxes.push(up);
      return boxes;
    };
    // The section named, or what was opened: "2" is in Bedrooms and in Bathrooms, and the one asked for is the nearer.
    let anchor = node;
    const nearest = (matches: DOMElementNode[]) => {
      if (matches.length < 2) return matches[0];
      const order = [...state.selectorMap.values()];
      const at = order.findIndex(item => item.backendNodeId === anchor.backendNodeId);
      const around = above(order[at] ?? anchor);
      // By the closest box they share, then what the opening brought, then the first one below the section's name: the
      // page read leaves out plain boxes, so the first often says nothing.
      const rank = (item: DOMElementNode) => {
        const shared = above(item).map(up => around.indexOf(up)).find(index => index >= 0) ?? around.length;
        const below = order.indexOf(item) - at;
        return [shared, before.has(item.backendNodeId) ? 1 : 0, below > 0 ? below : order.length - below];
      };
      const closer = (a: number[], b: number[]) => (a.map((value, index) => value - b[index]).find(gap => gap !== 0) ?? 0) < 0;
      return matches.reduce((best, item) => (closer(rank(item), rank(best)) ? item : best));
    };
    const look = () => {
      const items = [...state.selectorMap.values()];
      fresh = items.filter(item => !before.has(item.backendNodeId) && name(item) && name(item).length <= 60);
      // An open panel's choices were there already, so any box counts; other elements only when the opening brought them.
      const pool = items.filter(item => isToggle(item) || /^(?:option|menuitem|menuitemradio|menuitemcheckbox)$/.test(item.attributes.role ?? '') || fresh.includes(item));
      const near = closeOption(pool.map(uncounted), wanted);
      const counted = pool.filter(item => controlName(name(item)) === wanted);
      return (
        nearest(pool.filter(item => name(item).toLowerCase() === wanted || uncounted(item).toLowerCase() === wanted)) ??
        // A bare number at the end is a count only when one choice alone reads so: "Windows" is not "Windows 10" beside "Windows 11".
        (counted.length === 1 ? counted[0] : undefined) ??
        (near === null ? undefined : nearest(pool.filter(item => uncounted(item) === near)))
      );
    };
    // A panel that fetches its choices shows them a moment later.
    const lookTwice = async () => {
      const found = look();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 800));
      state = await page.getState(false);
      return look();
    };
    // Many sites keep every section inside one "Filter" panel (live, two of three shops): the section is opened there next.
    const section = () => {
      const called = input.filter?.trim().toLowerCase();
      if (!called) return undefined;
      const items = [...state.selectorMap.values()].filter(item => item.backendNodeId !== node.backendNodeId && item.tagName?.toLowerCase() !== 'a' && !isToggle(item));
      const exact = items.find(item => uncounted(item).toLowerCase() === called);
      if (exact) return exact;
      // A heading that says more than the name (live, a government site's "Filter by Topic"): the only one that opens and has it.
      const words = (text: string) => ` ${text.toLowerCase().split(new RegExp('[^\\p{L}\\p{N}]+', 'u')).filter(Boolean).join(' ')} `;
      const longer = items.filter(item => (item.attributes['aria-expanded'] !== undefined || item.tagName?.toLowerCase() === 'summary') && words(name(item)).includes(words(called)));
      return longer.length === 1 ? longer[0] : undefined;
    };
    // What is open already is not pressed: a second press on "Filter" closes it.
    anchor = section() ?? node;
    // A closed section shows none of its choices: what matches now belongs to another one.
    if (anchor.attributes['aria-expanded'] !== 'false') option ??= look();
    if (!option && !section() && node.attributes['aria-expanded'] !== 'true') {
      try {
        state = await press(node);
      } catch (error) {
        // Its own panel is open over the button: told to close what covers it, the model shut the filters it had come for (live, a furniture shop).
        const [, panel, buttons = ''] = /is covered by <[^"]*"([^"]*)"(?:; its buttons: (.*?))?; close or move past/.exec(String(error)) ?? [];
        if (!panel || !/filter|sort|refine/i.test(panel) || !/filter|sort|refine/i.test(name(node))) throw error;
        return missing(`"${panel}" is already open, and nothing in it reads "${choice}" yet. Do not close it: use apply_filter on the section of it that holds the choice${buttons ? ` (${buttons})` : ''}.`);
      }
      option = await lookTwice();
    }
    const inner = option ? undefined : section();
    if (inner) {
      anchor = inner;
      if (inner.attributes['aria-expanded'] !== 'true') state = await press(inner);
      option = await lookTwice();
    }
    if (!option) {
      // Choices that are plain links, there all along (live, a bookshop's "Hardcover (97)"): only when one alone has the name.
      const links = [...state.selectorMap.values()].filter(item => item.backendNodeId !== node.backendNodeId && uncounted(item).toLowerCase() === wanted);
      if (links.length === 1) option = links[0];
    }
    // A section can hold a list to choose from instead of boxes (live, a government site's "Topic").
    for (const list of option ? [] : fresh.concat([...state.selectorMap.values()].filter(item => !before.has(item.backendNodeId) && !name(item))).filter(item => item.tagName?.toLowerCase() === 'select').slice(0, 3)) {
      if (!(await page.selectOption(list, choice)).selected) continue;
      option = list;
      state = await page.getState(false);
      break;
    }
    if (!option) {
      const offered = [...new Set(fresh.map(name))].slice(0, 25);
      return missing(`"${filter}" is open, and nothing in it reads "${choice}".${offered.length > 0 ? ` It shows: ${offered.map(item => `"${item}"`).join(', ')}. Pick one of these, or fill its fields.` : ' Read the page for what it offers now.'}`);
    }
    const picked = option.tagName?.toLowerCase() === 'select' ? choice : name(option);
    const id = option.backendNodeId;
    const listed = option.tagName?.toLowerCase() === 'select';
    if (!listed && (!isToggle(option) || toggleState(option) !== true)) state = await press(option);
    // The Apply of this panel, not of the page: the closest box around the choice that holds one.
    let apply: DOMElementNode | undefined;
    const items = [...state.selectorMap.values()];
    const applies = items.filter(item => (item.tagName?.toLowerCase() === 'button' || item.attributes.role === 'button') && item.attributes.disabled !== 'true' && PANEL_APPLY.test(name(item)));
    const inside = (item: DOMElementNode, box: DOMElementNode) => {
      for (let up = item.parent; up; up = up.parent) if (up === box) return true;
      return false;
    };
    const bare = (item: DOMElementNode) => /^\W*apply\W*$/i.test(name(item));
    let box = items.find(item => item.backendNodeId === id)?.parent ?? null;
    for (let level = 0; box && level < 12 && !apply && !/^(?:body|main|html)$/i.test(box.tagName ?? ''); level++, box = box.parent) {
      const here = applies.filter(item => inside(item, box!));
      // Several at once are a list's own buttons (each job has its "Apply"), and none of them is this panel's.
      if (here.length > 1) break;
      // A box that also holds a link to somewhere else is the page, not the panel: a bare "Apply" there may send something.
      if (here[0] && bare(here[0]) && items.some(item => item.tagName?.toLowerCase() === 'a' && !/^(?:#|javascript:|$)/i.test(item.attributes.href ?? '') && inside(item, box!)) && before.has(here[0].backendNodeId)) break;
      apply = here[0];
    }
    // "Apply" alone also sends a job or a loan application. The button of a form that is no search, or beside a box nobody
    // opened a filter for, is left to click_element, where the model says what the press commits and the user is asked.
    let leftAlone = '';
    if (apply && bare(apply)) {
      const form = isToggle(node) ? null : await page.formCommitInfo(apply);
      if (!form || (form.inForm && form.isSubmitter && !form.searchForm)) {
        leftAlone = name(apply);
        apply = undefined;
      }
    }
    const pressed = apply ? name(apply) : '';
    if (apply) state = await press(apply);
    const chosen = () => {
      const now = [...state.selectorMap.values()].find(item => item.backendNodeId === id);
      if (now && (listed || toggleState(now) === true || now.attributes['aria-selected'] === 'true')) return true;
      // The control that opened the list now names the choice: "Sort Most relevant" became "Sort Most helpful" (live, told
      // as not chosen six times in one task).
      const says = (item: DOMElementNode) => ` ${name(item)} `.toLowerCase().includes(` ${picked.toLowerCase()} `);
      const opener = [...state.selectorMap.values()].find(item => item.backendNodeId === node.backendNodeId) ??
        [...state.selectorMap.values()].find(item => item.backendNodeId !== id && !before.has(item.backendNodeId) && item.attributes['aria-expanded'] !== undefined && says(item));
      return !!opener && opener !== now && !says(node) && says(opener);
    };
    // A list that filters itself shows the choice, in its box or its address, a moment after the press.
    if (!chosen() && page.url() === url) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      state = await page.getState(false);
    }
    const set = chosen();
    const moved = page.url() !== url;
    // "Sony" in a menu called Brands is a link to a page about Sony (live): the search that was filtered is gone.
    // "/games" to "/games/free" is the same list, narrowed (live, told as another page).
    const [from, to] = [url, page.url()].map(address => new URL(address).pathname.replace(/\/$/, ''));
    const left = moved && to !== from && !(from && to.startsWith(`${from}/`));
    const passed = !leftAlone && !left && (set || moved || !!pressed);
    // Some choices start the list over (live, picking a series on a furniture shop dropped the colour and the sort).
    const kept = new URL(page.url()).searchParams;
    const lost = moved ? [...new URL(url).searchParams.keys()].filter(key => !kept.has(key) && !/^(?:p|pg|page|start|offset|cursor)$/i.test(key)) : [];
    const dropped = lost.length > 0 && !left ? ` The address had ${lost.map(key => `"${key}"`).join(', ')} before and no longer has: what was set there may be gone, so look and set it again.` : '';
    return finish(
      `Filter "${filter}": chose "${picked}"${pressed ? ` and pressed "${pressed}"` : ''}.${set ? ' It shows as chosen.' : ''}${moved ? ` The address is now ${page.url()}.` : ''}${leftAlone ? ` "${leftAlone}" was not pressed, because it may send a form: if it only applies the filter, press it with click_element.` : left ? ' That is another page than the list this started from: check that what was searched for and set before still holds there; if not, go_back and use the filter of the list itself.' : passed ? ' Check that the list changed; this wording is evidence for the requirement.' : ' The page does not show it as chosen yet: look for it before going on.'}${dropped}`,
      passed,
    );
  }

  async handleHandleDialog(input: z.infer<typeof handleDialogActionSchema.schema>): Promise<ActionResult> {
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t(input.accept ? 'act_dialogAccept' : 'act_dialogDismiss'));
    const page = await this.context.browserContext.getCurrentPage();
    const msg = await page.handleDialog(input.accept, input.prompt_text);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }
}
