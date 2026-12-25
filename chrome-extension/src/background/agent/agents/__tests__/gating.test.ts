import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import {
  call,
  click,
  createHarness,
  done,
  plan,
  settle,
  stubChrome,
  textOf,
  typeText,
  until,
} from '../../__tests__/fakes';
import type { Script } from '../../__tests__/fakes';
import { endsOnOpenedPanel } from '../../validation/done-evidence';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const keepPlanning: Script[] = Array(8).fill(plan({ macro_objective: 'EXPLORE_PAGE', next_goal: 'Carry on' }));

async function run(
  options: Parameters<typeof createHarness>[0],
  setUp: (h: ReturnType<typeof createHarness>) => void | Promise<void> = () => {},
) {
  const h = createHarness({ planner: keepPlanning, ...options });
  await setUp(h);
  const execution = h.executor.execute();
  await until(() => h.llm.remaining('navigator') === 0 || h.executor.getContext().waitingForHuman);
  await vi.advanceTimersByTimeAsync(2000);
  const context = h.executor.getContext();
  const asked = context.pendingQuestion?.question ?? null;
  const sent = h.llm
    .requestsFor('navigator')
    .map(request => textOf(request.messages))
    .join('\n');
  await h.executor.cancel();
  await settle(execution);
  return { h, context, asked, sent };
}

const shop = {
  url: 'https://shop.test/',
  title: 'Shop',
  elements: [{ tag: 'button', attributes: { 'aria-label': 'Services' } }],
};
const noForm = { inForm: false, isSubmitter: false, paymentFields: false, submitLabels: [] };

describe('A form that could not be read', () => {
  it('is read again before the user is asked about a payment', async () => {
    let reads = 0;
    const { h, asked } = await run({ pages: [shop], navigator: [click(0), done('Opened', true)] }, ({ browser }) => {
      browser.formFor = () => {
        if (reads++ === 0) throw new Error('No node with given id found');
        return noForm;
      };
    });
    expect(asked).toBeNull();
    expect(h.browser.actions.map(action => action.type)).toContain('click');
  });

  it('is still asked about when the second read fails too', async () => {
    const { h, asked } = await run({ pages: [shop], navigator: [click(0)] }, ({ browser }) => {
      browser.formFor = () => {
        throw new Error('Execution context was destroyed');
      };
    });
    expect(asked).toContain('Services');
    expect(h.browser.actions).toEqual([]);
  });
});

describe('A page read again while the form was inspected', () => {
  const button = (name: string, node?: number) => ({ tag: 'button', attributes: { 'aria-label': name }, node });
  const renumbered = { ...shop, elements: [button('Help', 1), button('Services', 100)] };

  it('clicks the element the model chose, at its new number', async () => {
    let inspected = false;
    const { h } = await run({ pages: [shop], navigator: [click(0), done('Opened', true)] }, ({ browser }) => {
      browser.formFor = () => {
        // What Page.locateElement does for a detached node: read the page again, then inspect the element found there.
        if (!inspected) browser.show(renumbered);
        inspected = true;
        return noForm;
      };
    });
    expect(h.browser.actions.find(action => action.type === 'click')?.index).toBe(1);
  });

  it('clicks nothing when the element is gone', async () => {
    let inspected = false;
    const { h } = await run({ pages: [shop], navigator: [click(0), done('Opened', true)] }, ({ browser }) => {
      browser.formFor = () => {
        if (!inspected) browser.show({ ...shop, elements: [button('Help', 1)] });
        inspected = true;
        return noForm;
      };
    });
    expect(h.browser.actions.filter(action => action.type === 'click')).toEqual([]);
  });
});

describe('A drag on a page that re-rendered while the model was thinking', () => {
  it('follows both ends to their new numbers', async () => {
    const button = (name: string, node: number) => ({ tag: 'button', attributes: { 'aria-label': name }, node });
    const page = { ...shop, elements: [button('Card', 100), button('Done column', 101)] };
    let browser!: ReturnType<typeof createHarness>['browser'];
    const drag = () => {
      browser.show({ ...shop, elements: [button('Help', 1), button('Card', 100), button('Done column', 101)] });
      return [call('click_element', { index: 0, commits: 'none', target: '', drop_on: 1 })];
    };
    const { h } = await run({ pages: [page], navigator: [drag, done('Moved', true)] }, harness => {
      browser = harness.browser;
    });
    expect(h.browser.actions.find(action => action.type === 'drag')).toMatchObject({ index: 1, target: 2 });
  });
});

describe('A click that opens a filter panel', () => {
  it('is recorded under one name, so finishing on it is noticed', async () => {
    const { context } = await run({
      pages: [{ ...shop, elements: [{ text: 'Filter Results' }] }],
      navigator: [click(0, 'none', 'Filter Results'), done('Done', true)],
    });
    expect(endsOnOpenedPanel(context)).toBe(true);
  });
});

describe('A "Proceed" to a hand-off', () => {
  it('approves no action; a yes to a question about an action still does', async () => {
    const { context } = await run({ pages: [shop], navigator: [done('x', true)] });
    context.approvedQuestion = 'Please solve the CAPTCHA, then I will submit the form. Proceed?';
    expect(context.approvedQuestion).toBeNull();
    context.approvedQuestion = 'Should I send this email?';
    expect(context.approvedQuestion).toBe('Should I send this email?');
  });

  it('is not sent back as a yes that was never acted on', async () => {
    const h = createHarness({
      pages: [shop],
      planner: keepPlanning,
      navigator: [
        call('ask_human', { question: 'Please complete the CAPTCHA. Can you do that?', type: 'confirmation' }),
      ],
    });
    const execution = h.executor.execute();
    await until(() => h.executor.getContext().waitingForHuman);
    await h.executor.submitHumanResponse('Proceed');
    expect(h.executor.getContext().yesPending).toBeNull();
    await h.executor.cancel();
    await settle(execution);
  });
});

describe('Clearing browsing data', () => {
  const wipe = call('manage_privacy', { action: 'clearData', clearTypes: ['cookies'] });
  const intent = (asked: boolean) => call('intent_check', { asked });

  it('is refused, without a question to the user, when their request does not ask for it', async () => {
    const { asked, sent } = await run({
      task: 'Track my parcel',
      pages: [shop],
      navigator: [wipe, intent(false), done('Blocked', false)],
    });
    expect(asked).toBeNull();
    expect(sent).toContain('does not ask to clear browsing data');
  });

  it('is put to the user when their request asks for it', async () => {
    const { asked } = await run({ task: 'Clear my cookies', pages: [shop], navigator: [wipe, intent(true)] });
    expect(asked).toContain('Clear browsing data (cookies)');
  });
});

describe('A number field that pads with a zero', () => {
  it('holds what was typed', async () => {
    const { sent } = await run(
      {
        pages: [{ ...shop, elements: [{ tag: 'input', attributes: { 'aria-label': 'Month', value: '03' } }] }],
        navigator: [typeText(0, '3'), done('Typed', true)],
      },
      async ({ browser }) => {
        const page = await browser.getCurrentPage();
        (page as unknown as { inputTextNode: () => Promise<unknown> }).inputTextNode = async () => ({
          matched: false,
          secret: false,
          actualLength: 2,
          actual: '03',
        });
      },
    );
    expect(sent).not.toContain('The field now shows');
    expect(sent).not.toContain('not "3" as typed');
  });
});
