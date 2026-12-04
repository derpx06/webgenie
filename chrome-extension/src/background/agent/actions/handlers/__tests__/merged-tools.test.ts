import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, createHarness, done, plan, settle, stubChrome, textOf, until, type PageSpec } from '../../../__tests__/fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const page: PageSpec = {
  url: 'https://app.test/',
  title: 'App',
  text: ['Total: $42.00'],
  elements: [{ text: 'Menu' }, { text: 'Basket' }],
};

/** Runs one action and returns what the browser was asked to do. */
async function run(
  name: string,
  args: Record<string, unknown>,
  task = 'Use the page',
  seed?: (h: ReturnType<typeof createHarness>) => void,
) {
  const h = createHarness({
    task,
    pages: [page],
    planner: Array(6).fill(plan()),
    navigator: [call(name, args), done('Used')],
  });
  seed?.(h);
  const execution = h.executor.execute();
  await until(() => h.llm.remaining('navigator') === 0);
  await h.executor.cancel();
  await settle(execution);
  return h.browser.actions;
}

/**
 * The verbs the model almost never chose are options of the tool it does choose. Every one of them still reaches the
 * same browser call, so a page that needs a hover menu, a context menu, a drag, a second tab or a text scroll is not
 * out of reach with a smaller tool list.
 */
describe('the gestures folded into click_element', () => {
  it('clicks by default and hovers, right-clicks or drags when an option says so', async () => {
    expect(await run('click_element', { index: 1, commits: 'none', target: '' })).toEqual([
      { type: 'click', index: 1, label: 'Basket' },
    ]);
    expect(await run('click_element', { index: 0, hover: true, commits: 'none', target: '' })).toEqual([
      { type: 'hover', index: 0, label: 'Menu' },
    ]);
    expect(await run('click_element', { index: 0, right: true, commits: 'none', target: '' })).toEqual([
      { type: 'right_click', index: 0, label: 'Menu' },
    ]);
    expect(await run('click_element', { index: 0, drop_on: 1, commits: 'none', target: '' })).toEqual([
      { type: 'drag', index: 0, target: 1 },
    ]);
    expect(await run('click_element', { index: 1, double: true, commits: 'none', target: '' })).toEqual([
      { type: 'double_click', index: 1, label: 'Basket' },
    ]);
  });
});

/**
 * Skyvern's `desired_state`: a filter or option the task wants set is often set already, and clicking it then turns
 * it off — the wrong move, and one the agent has to notice and undo. The state the call asks for is what it gets.
 */
describe('a checkbox, switch or radio with desired_state', () => {
  const toggles: PageSpec = {
    url: 'https://shop.test/filters',
    title: 'Filters',
    elements: [
      { tag: 'input', text: 'In stock', attributes: { type: 'checkbox', 'aria-checked': 'true' } },
      { tag: 'input', text: 'On sale', attributes: { type: 'checkbox', 'aria-checked': 'false' } },
      { text: 'Apply' },
    ],
  };

  async function click(args: Record<string, unknown>) {
    const h = createHarness({
      task: 'Filter the list',
      pages: [toggles],
      planner: Array(6).fill(plan()),
      navigator: [call('click_element', { target: '', ...args }), done('Filtered')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);
    return { actions: h.browser.actions, said: h.llm.requestsFor('navigator').map(request => textOf(request.messages)).join('\n') };
  }

  it('leaves one already in that state alone, and says so', async () => {
    const { actions, said } = await click({ index: 0, desired_state: 'checked', commits: 'none' });
    expect(actions).toEqual([]);
    expect(said).toContain('is already checked; it was left as it is');
  });

  it('clicks one that is not in that state yet', async () => {
    const { actions } = await click({ index: 1, desired_state: 'checked', commits: 'none' });
    expect(actions).toEqual([{ type: 'click', index: 1, label: 'On sale' }]);
  });

  it('clicks a checked one when the state asked for is the other one', async () => {
    const { actions } = await click({ index: 0, desired_state: 'unchecked', commits: 'none' });
    expect(actions).toEqual([{ type: 'click', index: 0, label: 'In stock' }]);
  });

  it('clicks an element that is not a toggle, whatever the state says', async () => {
    const { actions } = await click({ index: 2, desired_state: 'checked', commits: 'none' });
    expect(actions).toEqual([{ type: 'click', index: 2, label: 'Apply' }]);
  });
});

describe('the options that replaced a tool of their own', () => {
  it('opens an address in this tab or a new one', async () => {
    const task = 'Open https://other.test/ and tell me its heading';
    expect(await run('go_to_url', { url: 'https://other.test/' }, task)).toEqual([{ type: 'navigate', url: 'https://other.test/' }]);
    expect(await run('go_to_url', { url: 'https://other.test/', new_tab: true }, task)).toEqual([
      { type: 'open_tab', url: 'https://other.test/' },
    ]);
  });

  it('goes back, or forward when asked', async () => {
    expect(await run('go_back', {})).toEqual([{ type: 'go_back' }]);
    expect(await run('go_back', { forward: true })).toEqual([{ type: 'go_forward' }]);
  });

  it('switches to a tab, or closes it', async () => {
    const seed = (h: { browser: { tabs: Array<{ id: number; url: string; title: string; mine?: boolean }> } }) =>
      h.browser.tabs.push({ id: 7, url: 'https://other.test/', title: 'Other', mine: true });
    expect(await run('switch_tab', { tab_id: 7 }, 'Use the page', seed)).toEqual([{ type: 'switch_tab', tabId: 7 }]);
    expect(await run('switch_tab', { tab_id: 7, action: 'close' }, 'Use the page', seed)).toEqual([
      { type: 'close_tab', tabId: 7 },
    ]);
  });

  // The ids are the one thing the model cannot guess, so a wrong one comes back with the list, the way a stale
  // element index comes back with the current elements.
  it('names the open tabs when asked for one that is not there', async () => {
    const h = createHarness({
      task: 'Use the page',
      pages: [page],
      planner: Array(6).fill(plan()),
      navigator: [call('switch_tab', { tab_id: 99 }), done('Used')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);
    expect(h.browser.actions).toEqual([]);
    const said = h.events.map(event => String(event.data?.details ?? '')).join('\n');
    expect(said).toContain('There is no tab 99');
    expect(said).toContain('Open tab ids: 1');
  });

  it('scrolls to a text instead of by screens when one is named', async () => {
    expect(await run('scroll', { direction: 'down', text: '$42.00' })).toEqual([{ type: 'scroll_to_text', text: '$42.00' }]);
  });
});
