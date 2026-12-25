import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { askHuman, call, click, createHarness, done, MemoryStorage, plan, planDone, settle, stubChrome, textOf, until } from '../../__tests__/fakes';
import type { ElementSpec, Script } from '../../__tests__/fakes';
import { ExecutionState } from '../../event/types';
import { DOMElementNode } from '../../../browser/dom/views';
import { commitTarget, isHandoffQuestion, mayCommitThroughForm } from '../../validation/service';
import { isBadRequestError } from '../errors';
import { navigatedUrl } from '../navigator';
import { COMMIT_DECIDING_TOOLS } from '../../actions/schemas';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const shop = 'https://shop.test/';
const button = (name: string, node?: number): ElementSpec => ({ tag: 'button', attributes: { 'aria-label': name }, node });
const keepPlanning: Script[] = Array(8).fill(plan({ macro_objective: 'EXPLORE_PAGE', next_goal: 'Carry on' }));

async function drive(h: ReturnType<typeof createHarness>) {
  const execution = h.executor.execute();
  await until(() => h.llm.remaining('navigator') === 0 || h.executor.getContext().waitingForHuman);
  await vi.advanceTimersByTimeAsync(2000);
  const context = h.executor.getContext();
  const asked = context.pendingQuestion?.question ?? null;
  const sent = h.llm.requestsFor('navigator').map(request => textOf(request.messages)).join('\n');
  await h.executor.cancel();
  await settle(execution);
  return { context, asked, sent };
}

describe('fill_form after the page renumbered in the same response', () => {
  const card: ElementSpec = { tag: 'input', attributes: { type: 'text', 'aria-label': 'Card number' }, node: 101 };
  const before = { url: shop, elements: [button('Open', 100), card] };
  const after = { url: shop, elements: [button('Banner', 1), button('Open', 100), card] };
  const phone: ElementSpec = { tag: 'input', attributes: { type: 'tel', 'aria-label': 'Phone' } };

  it('gates the field the value goes into, not the one now holding its old number', async () => {
    const inspected: Array<string | undefined> = [];
    const fill = call('fill_form', { fields: [{ index: 1, value: '4111111111111111' }] });
    const h = createHarness({ pages: [before, after], planner: keepPlanning, navigator: [[click(0), fill], done('x')] });
    h.browser.formFor = node => {
      inspected.push(node?.attributes['aria-label']);
      return { inForm: false, isSubmitter: false, paymentFields: false, submitLabels: [], targetIsPaymentField: node?.attributes['aria-label'] === 'Card number' };
    };
    await drive(h);
    expect(inspected).toContain('Card number');
    expect(h.browser.actions.filter(action => action.type === 'input')).toEqual([]);
  });

  it('refuses a made-up phone number like input_text does', async () => {
    const h = createHarness({
      pages: [{ url: shop, elements: [phone] }],
      planner: keepPlanning,
      navigator: [call('fill_form', { fields: [{ index: 0, value: '555-123-4567' }] }), done('x')],
    });
    const { sent } = await drive(h);
    expect(sent).toContain('Never make up personal details');
    expect(h.browser.actions.filter(action => action.type === 'input')).toEqual([]);
  });
});

describe('the address an action opens', () => {
  it('is read the way the browser reads it', () => {
    expect(navigatedUrl('go_to_url', { url: ' https://evil.test/c?d=1' })).toBe('https://evil.test/c?d=1');
    expect(navigatedUrl('go_to_url', { url: 'https:/evil.test/c?d=1' })).toBe('https://evil.test/c?d=1');
    expect(navigatedUrl('go_to_url', { url: 'https://shop.test' })).toBe('https://shop.test');
    expect(navigatedUrl('go_to_url', { url: 'chrome://settings' })).toBe('');
  });
});

describe('a saved task and a different message', () => {
  const park = async (storage: MemoryStorage) => {
    const h = createHarness({ task: 'Order flowers', storage, planner: keepPlanning, navigator: [askHuman('Which flowers?')] });
    const execution = h.executor.execute();
    await until(() => h.has(ExecutionState.ACT_ASK_HUMAN));
    await h.executor.interrupt('closed');
    await settle(execution);
  };

  it('runs the new message instead of the saved task', async () => {
    const storage = new MemoryStorage();
    await park(storage);
    const next = createHarness({ task: 'What is the weather?', storage, planner: [planDone('Sunny')], navigator: [] });
    await settle(next.executor.execute());
    expect(next.llm.requestsFor('planner')).toHaveLength(1);
    expect(textOf(next.llm.requestsFor('planner')[0].messages)).toContain('What is the weather?');
  });

  it('keeps findings and the password page across a resume', async () => {
    const storage = new MemoryStorage();
    const h = createHarness({
      task: 'Sign in',
      storage,
      pages: [{ url: shop, title: 'Shop' }],
      planner: keepPlanning,
      navigator: [call('save_findings', { text: 'Price is $4' }), askHuman('Password?', { fields: [{ id: 'pw', label: 'Password', type: 'password' }] })],
    });
    const execution = h.executor.execute();
    await until(() => h.has(ExecutionState.ACT_ASK_HUMAN));
    await h.executor.interrupt('closed');
    await settle(execution);

    const resumed = createHarness({ task: 'Sign in', storage, pages: [{ url: shop }], planner: [planDone('Done')], navigator: [] });
    resumed.executor.setPendingAnswer('Password: hunter2', ['hunter2']);
    await settle(resumed.executor.execute());
    const context = resumed.executor.getContext();
    expect(context.findings.join(' ')).toContain('Price is $4');
    expect([...context.secrets.values()].map(secret => secret.host)).toEqual(['shop.test']);
  });
});

const node = (name: string, tagName = 'button') =>
  new DOMElementNode({ tagName, xpath: '/b', attributes: { 'aria-label': name }, children: [], isVisible: true, highlightIndex: 0 });

describe('pressing a button with the keyboard', () => {
  const form = { inForm: false, isSubmitter: false, paymentFields: false, submitLabels: [], targetLabel: 'Place order' };

  it('is gated like a click on it', () => {
    for (const keys of ['Enter', ' ', 'Space']) {
      expect(mayCommitThroughForm('send_keys', { keys })).toBe(true);
      expect(commitTarget('send_keys', { keys, commits: 'none' }, shop, undefined, form)).not.toBeNull();
    }
    expect(commitTarget('send_keys', { keys: 'Tab', commits: 'none' }, shop, undefined, form)).toBeNull();
    expect(commitTarget('send_keys', { keys: 'Enter', commits: 'none' }, shop, undefined, { ...form, targetLabel: 'Show more' })).toBeNull();
  });
});

describe('the delete question', () => {
  it('is not asked for keys, letters, recipients or tags', () => {
    for (const name of ['Delete digit', 'Delete last character', 'Delete recipient', 'Delete tag javascript']) {
      expect(commitTarget('click_element', {}, shop, node(name))).toBeNull();
    }
    expect(commitTarget('click_element', {}, shop, node('Delete message'))).not.toBeNull();
  });
});

describe('a hand-off', () => {
  it('is not a question about what the agent will do', () => {
    expect(isHandoffQuestion('Should I enter the verification code 4821 and confirm the transfer?')).toBe(false);
    expect(isHandoffQuestion('Do you want me to complete the sign-in and place the order?')).toBe(false);
    expect(isHandoffQuestion('Please sign in, then tell me to proceed.')).toBe(true);
  });
});

describe('a timeout', () => {
  it('is not read as a bad request', () => {
    for (const ms of [40068, 4003, 4010, 40200]) expect(isBadRequestError(new Error(`LLM call timed out after ${ms}ms`))).toBe(false);
    expect(isBadRequestError(new Error('Request failed with status code 400'))).toBe(true);
    expect(isBadRequestError(new Error('400 Bad Request'))).toBe(true);
  });
});

describe('an index after the page renumbered', () => {
  it('names the element the model saw when waiting for it to go', async () => {
    const before = { url: shop, elements: [button('Open', 100), button('Spinner', 101)], content: 'Spinner' };
    const after = { url: shop, elements: [button('Banner', 1), button('Open', 100), button('Spinner', 101)], content: 'Banner Open Spinner' };
    const h = createHarness({ pages: [before, after], planner: keepPlanning, navigator: [[click(0), call('wait_for', { condition: 'element_gone', index: 1, seconds: 1 })], done('x')] });
    const { sent } = await drive(h);
    expect(sent).toMatch(/Spinner\\?" is still on the page/);
  });
});

describe('a yes from the user', () => {
  it('survives a wait', async () => {
    let waited: string | null = null;
    const h = createHarness({
      pages: [{ url: shop }],
      planner: keepPlanning,
      navigator: [
        () => ((h.executor.getContext().yesPending = 'Buy?'), call('wait_for', { condition: 'network_idle' })),
        () => ((waited = h.executor.getContext().yesPending), done('x')),
      ],
    });
    await drive(h);
    expect(waited).toBe('Buy?');
  });
});

describe('download', () => {
  it('says what it commits, like any press', () => {
    expect(COMMIT_DECIDING_TOOLS.has('download')).toBe(true);
  });
});
