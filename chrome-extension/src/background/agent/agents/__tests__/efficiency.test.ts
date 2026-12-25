import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, click, createHarness, done, plan, settle, stubChrome, textOf, typeText, until } from '../../__tests__/fakes';
import type { ElementSpec, Script } from '../../__tests__/fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(elements: ElementSpec[], navigator: Script[], text: string[] = []) {
  const h = createHarness({
    pages: [{ url: 'https://book.test/', title: 'Book', elements, text }],
    planner: Array(8).fill(plan({ macro_objective: 'EXPLORE_PAGE', next_goal: 'Carry on' })),
    navigator,
  });
  const execution = h.executor.execute();
  await until(() => h.llm.remaining('navigator') === 0);
  await vi.advanceTimersByTimeAsync(2000);
  const sent = h.llm.requestsFor('navigator').map(request => textOf(request.messages));
  await h.executor.cancel();
  await settle(execution);
  return { h, sent, actions: h.browser.actions, context: h.executor.getContext() };
}

const button = (name: string): ElementSpec => ({ tag: 'button', attributes: { 'aria-label': name } });
const segment = (name: string): ElementSpec => ({ tag: 'input', attributes: { role: 'spinbutton', 'aria-label': name } });

describe('Finishing in one response', () => {
  const assert = call('assert', { claim: 'The total is $40', evidence: 'Total: $40' });

  it('accepts done after bookkeeping that touches no page', async () => {
    const complete = call('task_notes', { action: 'add_parts', items: ['total'] });
    const { h } = await run([button('Pay later')], [[assert, complete, done('Forty dollars are due')]], ['Total: $40']);
    // The planner's next call checks the answer: it reads it only if 'done' ran.
    expect(textOf(h.llm.requestsFor('planner')[1].messages)).toContain('Forty dollars are due');
  });

  it('still ignores done after an action on the page', async () => {
    const box: ElementSpec = { tag: 'input', attributes: { type: 'text', 'aria-label': 'Name' } };
    const { sent } = await run([box], [[typeText(0, 'a'), done('The total is $40')], done('x')]);
    expect(sent[1]).toContain("'done' action was ignored");
  });

  it('ignores done sent with a calculation whose result it cannot have read', async () => {
    const sum = call('calculate', { values: [{ label: 'a', value: 1 }] });
    const { sent } = await run([button('Show total')], [[sum, done('The total is 1')], done('x')]);
    expect(sent[1]).toContain("'done' action was ignored");
  });

  it('does not finish when the assert in front of it fails', async () => {
    const { sent } = await run([button('Show total')], [[assert, done('The total is $40')], done('x')]);
    expect(sent[1]).toContain('Not asserted');
    expect(sent[1]).not.toContain("'done' action was ignored");
  });
});

describe('A calendar button beside a date that can be typed', () => {
  const opener = button('Choose date, selected date is Dec 7, 2026');
  const fields = [segment('Month'), segment('Day'), segment('Year'), opener];
  const open = click(3);

  it('is held back once, naming the fields, and clicked when asked again', async () => {
    const { sent, actions } = await run(fields, [open, open, done('x')]);
    expect(sent[1]).toContain('[0] Month');
    expect(sent[1]).toContain('[2] Year');
    expect(actions.filter(action => action.type === 'click')).toHaveLength(1);
  });

  it('is clicked at once when there is no field to type into', async () => {
    const readonly: ElementSpec = { tag: 'input', attributes: { placeholder: 'MM/DD/YYYY', readonly: '' } };
    const { actions } = await run([readonly, opener], [click(1), done('x')]);
    expect(actions.filter(action => action.type === 'click')).toHaveLength(1);
  });

  it('leaves an ordinary button next to date fields alone', async () => {
    const { actions } = await run([segment('Day'), button('Search')], [click(1), done('x')]);
    expect(actions.filter(action => action.type === 'click')).toHaveLength(1);
  });
});

describe('Fields filled one response at a time', () => {
  const box = (name: string): ElementSpec => ({ tag: 'input', attributes: { type: 'text', 'aria-label': name } });
  const boxes = [box('First'), box('Middle'), box('Last')];
  const hint = 'into one fill_form call';

  it('is told once to fill the rest together', async () => {
    const { sent } = await run(boxes, [typeText(0, 'a'), typeText(1, 'b'), typeText(2, 'c'), done('x')]);
    expect(sent[1]).not.toContain(hint);
    expect(sent[2]).toContain(hint);
    expect(sent[3].split(hint)).toHaveLength(2);
  });
});
