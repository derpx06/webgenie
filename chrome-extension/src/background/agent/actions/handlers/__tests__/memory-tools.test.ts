import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, createHarness, done, plan, planDone, settle, stubChrome, textOf, until, type ToolCall } from '../../../__tests__/fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Runs the given navigator calls, one per step, and returns every prompt both agents were sent. */
async function run(calls: ToolCall[]) {
  const h = createHarness({
    task: 'Test task',
    pages: [{ url: 'https://app.test/', title: 'App', text: ['A page'] }],
    planner: Array(calls.length + 4).fill(plan()),
    navigator: [...calls.map(one => [one]), [done('Finished')]].flatMap(step => [step]),
  });
  const execution = h.executor.execute();
  await until(() => h.llm.remaining('navigator') === 0);
  await h.executor.cancel();
  await settle(execution);
  return {
    context: h.executor.getContext(),
    prompts: h.llm.requests.map(request => textOf(request.messages)),
    last: textOf(h.llm.requests[h.llm.requests.length - 1].messages),
  };
}

describe('task_notes: notes', () => {
  it('shows every note in a later step, to both agents', async () => {
    const { prompts, last } = await run([call('task_notes', { action: 'note', items: ['The filters live behind "More"'] })]);
    expect(last).toContain('[TASK NOTES]\nNotes:\n- The filters live behind "More"');
    // The first prompt was sent before the note existed, so the block is what carries it forward.
    expect(prompts[0]).not.toContain('[TASK NOTES]');
  });

  it('does not keep the same note twice, and replace and clear do what they say', async () => {
    const twice = await run([
      call('task_notes', { action: 'note', items: ['Tried the site search; it ignores the location'] }),
      call('task_notes', { action: 'note', items: ['Tried the site search; it ignores the location'] }),
    ]);
    expect(twice.context.notes).toEqual(['Tried the site search; it ignores the location']);

    const replaced = await run([
      call('task_notes', { action: 'note', items: ['first'] }),
      call('task_notes', { action: 'replace_notes', items: ['second'] }),
    ]);
    expect(replaced.context.notes).toEqual(['second']);

    const cleared = await run([call('task_notes', { action: 'note', items: ['first'] }), call('task_notes', { action: 'clear_notes' })]);
    expect(cleared.context.notes).toEqual([]);
    expect(cleared.last).not.toContain('[TASK NOTES]');
  });

  it('says an empty note changed nothing, without counting it as a failure', async () => {
    const { MemoryHandler } = await import('../memory');
    const handler = new MemoryHandler({ notes: [], todos: [], emitEvent: () => {} } as never);
    const result = await handler.handleTaskNotes({ action: 'note' });
    expect(result.error).toBeFalsy();
    expect(result.extractedContent).toBe('Nothing changed: task_notes note needs items.');
  });
});

describe('task_notes: the checklist', () => {
  it('shows every part of the task, done and not done, above the notes in a later step', async () => {
    const { last } = await run([
      call('task_notes', { action: 'add_parts', items: ['Find the opening hours', 'Find the phone number'] }),
      call('task_notes', { action: 'complete_parts', items: ['Find the opening hours'] }),
      call('task_notes', { action: 'note', items: ['Hours are in the footer'] }),
    ]);
    expect(last).toContain('[TASK NOTES]\nParts of the task:\n1. [x] Find the opening hours\n2. [ ] Find the phone number\nNotes:\n- Hours are in the footer');
  });

  it('completes by number as well as by text, and says what it could not find', async () => {
    const { context, prompts } = await run([
      call('task_notes', { action: 'add_parts', items: ['one', 'two'] }),
      call('task_notes', { action: 'complete_parts', items: ['2', 'three'] }),
    ]);
    expect(context.todos).toEqual([{ text: 'one', done: false }, { text: 'two', done: true }]);
    expect(prompts.join('\n')).toContain('Not on the list: "three".');
  });

  it('adds an item once and reorders by number', async () => {
    const { context } = await run([
      call('task_notes', { action: 'add_parts', items: ['one', 'two', 'one'] }),
      call('task_notes', { action: 'reorder_parts', items: ['2'] }),
    ]);
    expect(context.todos.map(item => item.text)).toEqual(['two', 'one']);
  });
});

/** Runs a task to its end on one page and returns everything both agents were told, plus the answer accepted. */
async function finishOn(text: string[], calls: ToolCall[], answer: string) {
  const h = createHarness({
    task: 'Say what the page shows',
    pages: [{ url: 'https://shop.test/item', title: 'Item', text }],
    planner: [...Array(calls.length + 1).fill(plan()), planDone(answer), planDone(answer), planDone(answer)],
    navigator: [...calls.map(one => [one]), [done(answer)]],
  });
  await settle(h.executor.execute());
  return {
    context: h.executor.getContext(),
    prompts: h.llm.requests.map(request => textOf(request.messages)).join('\n'),
    answer: h.executor.getContext().finalAnswer,
  };
}

describe('assert', () => {
  it('passes a quote the page really shows and refuses one it does not', async () => {
    const { context, prompts } = await finishOn(
      ['The Blue Widget costs $42.00'],
      [
        call('assert', { claim: 'The widget costs $42.00', evidence: 'The Blue Widget costs $42.00' }),
        call('assert', { claim: 'The widget costs $19.00', evidence: 'The Blue Widget costs $19.00' }),
      ],
      'The Blue Widget costs $42.00',
    );
    expect(context.assertions.map(item => item.passed)).toEqual([true, false]);
    expect(prompts).toContain('is not on the page you are on');
  });

  it('passes a quote copied from the element list with its markup, and still refuses its words when absent', async () => {
    const quote = (price: string) =>
      `Uber - $50 Gift Card />\n\t[76]^<a href="/product/uber-50-gift-card/J33#tabbed-custome...">Rating 4.9 out of 5 />\n\t[77]<button type="button" covered="region skip target" disabled="true">${price} />`;
    const { context } = await finishOn(
      ['Uber - $50 Gift Card', 'Rating 4.9 out of 5', 'Unavailable'],
      [
        call('assert', { claim: 'It is unavailable', evidence: quote('Unavailable') }),
        call('assert', { claim: 'It is in stock', evidence: quote('In stock') }),
        call('assert', { claim: 'It is unavailable', evidence: '[76]^ <a href="/product/x">' }),
      ],
      'The $50 Uber gift card is unavailable',
    );
    expect(context.assertions.map(item => item.passed)).toEqual([true, false, false]);
  });

  it('sends back once a success stating a value no page showed and no assert passed', async () => {
    const { prompts } = await finishOn(['The Blue Widget costs $42.00'], [], 'The Blue Widget costs $19.00');
    expect(prompts).toContain('the answer states "19.00", which the current page does not show');
  });

  it('accepts the same answer once a claim is backed', async () => {
    const { prompts, answer } = await finishOn(
      ['The Blue Widget costs $42.00'],
      [call('assert', { claim: 'The widget costs $42.00', evidence: 'The Blue Widget costs $42.00' })],
      'The Blue Widget costs $42.00',
    );
    expect(prompts).not.toContain('which the current page does not show');
    expect(answer).toBe('The Blue Widget costs $42.00');
  });

  it('does not ask an answer of absence for evidence it cannot have', async () => {
    const { prompts } = await finishOn(['Nothing here'], [], 'No widget under 19 dollars was found on the site.');
    expect(prompts).not.toContain('which the current page does not show');
  });
});

describe('save_findings with a source', () => {
  it('keeps the page address with a finding, checks its quote, and counts a checked quote as a backed claim', async () => {
    const { context, prompts, answer } = await finishOn(
      ['The Blue Widget costs $42.00'],
      [
        call('save_findings', { text: 'Widget price $42.00', quote: 'The Blue Widget costs $42.00' }),
        call('save_findings', { text: 'Widget price $19.00', quote: 'The Blue Widget costs $19.00' }),
      ],
      'The Blue Widget costs $42.00',
    );
    expect(context.findings).toEqual(['Widget price $42.00 — "The Blue Widget costs $42.00" — https://shop.test/item']);
    expect(prompts).toContain('Not saved: the quote is not on the current page');
    expect(context.assertions).toMatchObject([{ claim: 'Widget price $42.00', passed: true, url: 'https://shop.test/item' }]);
    expect(prompts).not.toContain('which the current page does not show');
    expect(answer).toBe('The Blue Widget costs $42.00');
  });

  it('keeps the address even without a quote outside research', async () => {
    const { context } = await finishOn(['A page'], [call('save_findings', { text: 'Seen it' })], 'Seen it');
    expect(context.findings).toEqual(['Seen it — https://shop.test/item']);
  });
});

describe('a claim checked before the task changed the page', () => {
  it('still passes once the page no longer shows it, so the agent does not undo its own work to check again', async () => {
    const h = createHarness({
      task: 'Open the modal, tell me its text, then close it',
      pages: [
        { url: 'https://shop.test/modal', title: 'Modal', text: ['This is a small modal'] },
        { url: 'https://shop.test/modal', title: 'Modal', text: ['Page without the modal'] },
      ],
      planner: [plan(), plan(), plan(), planDone('This is a small modal'), planDone('This is a small modal')],
      navigator: [[call('save_findings', { text: 'This is a small modal' })], [call('go_to_url', { url: 'https://shop.test/modal' })], [call('assert', { claim: 'The modal says it', evidence: 'This is a small modal' })], [done('This is a small modal')]],
    });
    await settle(h.executor.execute());
    const context = h.executor.getContext();
    expect(context.assertions.map(item => item.passed)).toEqual([true, true]);
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('showed those words earlier in this task');
  });
});

describe('what a quote was read from', () => {
  const assertLevy = call('assert', { claim: 'The levy is R 3 900', evidence: 'Levies R 3 900' });
  const runOne = async (h: ReturnType<typeof createHarness>, before?: (context: ReturnType<typeof h.executor.getContext>) => void) => {
    before?.(h.executor.getContext());
    await settle(h.executor.execute());
    return h;
  };

  it('scrolls checked words that are below the fold into view, and leaves the page alone when they are on screen', async () => {
    const plans = [plan(), planDone('The levy is R 3 900.'), planDone('The levy is R 3 900.')];
    const make = (page: { text: string[]; offscreenText?: string[] }) =>
      createHarness({ task: 'What is the levy', pages: [{ url: 'https://homes.test/1', title: 'Flat', ...page }], planner: plans, navigator: [[assertLevy], [done('x')]] });
    const below = await runOne(make({ text: ['A flat'], offscreenText: ['Levies R 3 900'] }));
    expect(below.browser.actions).toContainEqual({ type: 'scroll_to_text', text: 'Levies R 3 900' });
    const inView = await runOne(make({ text: ['Levies R 3 900'] }));
    expect(inView.browser.actions.filter(action => action.type === 'scroll_to_text')).toEqual([]);
    // A quote over two items with the first in view: the second is the one to show, by the words only it has.
    const both = call('assert', { claim: 'Two jobs', evidence: 'Electronics Engineer\nOpen to the public\nCivil Engineer' });
    const list = createHarness({ task: 'Name two jobs', pages: [{ url: 'https://jobs.test/', title: 'Jobs', text: ['Electronics Engineer'], offscreenText: ['Open to the public', 'Open to the public', 'Civil Engineer'] }], planner: plans, navigator: [[both], [done('x')]] });
    await runOne(list);
    expect(list.browser.actions).toContainEqual({ type: 'scroll_to_text', text: 'Civil Engineer' });
  });

  it('backs a claim with the data fetch_json read from this site, never with another site\'s', async () => {
    const plans = [plan(), planDone('The levy is R 3 900.'), planDone('The levy is R 3 900.'), planDone('The levy is R 3 900.')];
    for (const [url, passed] of [['https://api.homes.test/v1/1', true], ['https://elsewhere.test/1', false]] as const) {
      const h = createHarness({ task: 'What is the levy', pages: [{ url: 'https://homes.test/1', title: 'Flat', text: ['A flat'] }], planner: plans, navigator: [[assertLevy], [done('x')]] });
      await runOne(h, context => { context.jsonRead = { url, text: '{"label":"Levies R 3 900"}' }; });
      expect(h.executor.getContext().assertions[0].passed).toBe(passed);
    }
  });
});

describe('earlier evidence is not a loophole', () => {
  it('does not back a claim with a fragment of an earlier quote', async () => {
    const h = createHarness({
      task: 'Check the price',
      pages: [
        { url: 'https://shop.test/a', title: 'A', text: ['The Blue Widget costs $42.00'] },
        { url: 'https://shop.test/a', title: 'A', text: ['Another page'] },
      ],
      planner: [plan(), plan(), plan(), planDone('x'), planDone('x'), planDone('x')],
      navigator: [[call('save_findings', { text: 'The Blue Widget costs $42.00' })], [call('go_to_url', { url: 'https://shop.test/a' })], [call('assert', { claim: 'The price is $19', evidence: '$' })], [done('x')]],
    });
    await settle(h.executor.execute());
    expect(h.executor.getContext().assertions.map(item => item.passed)).toEqual([true, false]);
  });
});

describe('the task_notes checklist in the panel', () => {
  it('tells the panel what changed but never the items the model wrote', async () => {
    const h = createHarness({
      task: 'Log in with the password shown on this page',
      pages: [{ url: 'https://app.test/', title: 'App', text: ['Use password Hunter2-Shown!'] }],
      planner: [plan(), plan(), plan()],
      navigator: [[call('task_notes', { action: 'add_parts', items: ['Type password Hunter2-Shown!', 'Click Login'] })], [done('Done')]],
    });
    const run = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(run);
    expect(JSON.stringify(h.events.map(event => event.data.details))).not.toContain('Hunter2-Shown!');
    expect(textOf(h.llm.requests.at(-1)!.messages)).toContain('Type password Hunter2-Shown!');
  });
});
