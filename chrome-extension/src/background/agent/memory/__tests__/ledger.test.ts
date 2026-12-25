import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { TaskLedger, routeOf } from '../in-chat/ledger';
import { call, createHarness, done, plan, settle, stubChrome, textOf, until, type PageSpec } from '../../__tests__/fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the ledger itself', () => {
  it('collapses the same address into one line with a count and the newest note', () => {
    const ledger = new TaskLedger();
    ledger.visited('shop.test/search', 'no results');
    ledger.visited('shop.test/search', 'no results');
    ledger.visited('shop.test/search', '27 results');
    expect(ledger.all()).toHaveLength(1);
    expect(ledger.render(1600)).toBe('- seen shop.test/search x3: 27 results');
  });

  it('puts dead ends and refusals before pages, and drops pages seen once when the budget is tight', () => {
    const ledger = new TaskLedger();
    for (const page of ['a/1', 'a/2', 'a/3']) ledger.visited(page, 'a page');
    ledger.visited('a/4', 'seen twice');
    ledger.visited('a/4', 'seen twice');
    ledger.refused('click_element', 'the element has no visible area');
    ledger.deadEnd('a/9', 'you went back from it');

    const lines = ledger.render(130).split('\n');
    expect(lines[0]).toContain('dead end a/9');
    expect(lines[1]).toContain('refused click_element');
    expect(lines[2]).toContain('seen a/4 x2');
    expect(lines[lines.length - 1]).toMatch(/^- and \d+ more pages seen once$/);
    expect(ledger.render(130).length).toBeLessThanOrEqual(130 + '- and 3 more pages seen once'.length);
  });

  it('never drops a route or a dead end, however tight the budget', () => {
    const ledger = new TaskLedger();
    for (let i = 0; i < 6; i++) {
      ledger.recordRoute(
        'go_to_url',
        { url: 'https://shop.test/', text: '' },
        { url: `https://shop.test/search?q=query+number+${i}`, text: 'No results found' },
      );
      ledger.deadEnd(`shop.test/page-${i}`, 'you went back from it');
      ledger.refused('click_element', 'the element has no visible area');
      ledger.visited(`shop.test/seen-${i}`, 'a page');
    }

    const lines = ledger.render(300).split('\n');
    expect(lines.filter(line => line.startsWith('- route'))).toHaveLength(6);
    expect(lines.filter(line => line.startsWith('- dead end'))).toHaveLength(6);
    // Tight budgets cost the notes and the pages, never the lessons.
    expect(lines.some(line => line.includes('no results'))).toBe(false);
    expect(lines[lines.length - 1]).toMatch(/^- and \d+ more entries$/);
  });

  it('says so when the task comes back to a page that shows the same as when it left it', () => {
    const ledger = new TaskLedger();
    const all = { address: 'shop.test/wine', lines: ['Wine (390)', 'Color', 'Country'] };
    const filtered = { address: 'shop.test/wine?vintage=2020', lines: ['Wine (2)', '2020 Red Blend', '$9.99'] };
    expect(ledger.moved(all, filtered, 3, 'click_element "2020 (2)"')).toBe('');
    // Left for a page that is new, then back to the unfiltered list, then the same filter again.
    expect(ledger.moved(filtered, { address: 'shop.test/search?q=2020', lines: ['284 results'] }, 4, 'input_text "Search"')).toBe('');
    expect(ledger.moved({ address: 'shop.test/search?q=2020', lines: ['284 results'] }, all, 9, 'go_to_url "shop.test/wine"')).toContain('6 steps ago with click_element "2020 (2)"');
    expect(ledger.moved(all, filtered, 10, 'click_element "2020 (2)"')).toContain('6 steps ago with input_text "Search"');
    // A page that changed since (a cart with something in it now) is not the page it had.
    expect(ledger.moved(filtered, { address: 'shop.test/wine', lines: ['Wine (12)', 'Only 12 left', 'Color'] }, 11, 'click_element "Reset"')).toBe('');
  });

  it('keeps why a page was left, so an item ruled out is not opened and read again', () => {
    const ledger = new TaskLedger();
    const list = { address: 'shop.test/desks', lines: ['Desks (12)'] };
    const desk = { address: 'shop.test/desk-a', lines: ['Desk A', '$310'] };
    ledger.visited(list.address, 'Desks');
    ledger.moved(list, desk, 1, 'click_element "Desk A"', 'Opening Desk A.');
    ledger.visited(desk.address, 'Desk A');
    ledger.moved(desk, list, 2, 'go_back', 'Desk A is $310, over the $250 limit.');
    expect(ledger.render(1600)).toContain('seen shop.test/desk-a: Desk A (left with your note: "Desk A is $310, over the $250 limit.")');
    expect(ledger.render(1600)).not.toContain('Opening Desk A');
    expect(ledger.moved(list, desk, 5, 'click_element "Desk A"', 'Checking Desk A.')).toContain('Your note on leaving it: "Desk A is $310, over the $250 limit."');
    // Left again without a word: the first reason stands.
    ledger.moved(desk, list, 6, 'go_back', 'Going back to the list.');
    expect(ledger.render(1600)).toContain('over the $250 limit');
  });

  it('keeps the values a click brought up on a page, and not the counts of a filtered list', () => {
    const ledger = new TaskLedger();
    ledger.visited('food.test/soup', 'Soup');
    ledger.brought('food.test/soup', 'Nutrition', ['Nutrition: per serving', 'kcal', '363']);
    ledger.brought('food.test/soup', 'Vegan', ['Showing 1 to 23 of 23 results']);
    ledger.brought('food.test/soup', 'Method', ['Fry the onions']);
    expect(ledger.render(1600)).toBe('- seen food.test/soup: Soup (there "Nutrition" showed: Nutrition: per serving; kcal; 363)');
  });

  it('keeps apart two sets of filters that differ only at the end of a long address', () => {
    const ledger = new TaskLedger();
    const red = 'https://shop.test/collections/all-wine?filter.p.m.drinks.color=Red&filter.p.m.drinks.country=United+States';
    const at = (url: string) => ({ url, text: '' });
    ledger.recordRoute('click_element', at('https://shop.test/collections/all-wine'), at(red));
    ledger.recordRoute('click_element', at(red), at(`${red}&filter.p.m.drinks.vintage=2020`));
    for (const url of [red, `${red}&filter.p.m.drinks.vintage=2020`]) ledger.visited(url.replace('https://', ''), 'Wine');
    const lines = ledger.render(1600).split('\n');
    expect(lines[0]).toContain('[color=Red&country=United States]');
    expect(lines[1]).toContain('[color=Red&country=United States&vintage=2020]');
    expect(lines[3]).toContain('vintage=2020');
    expect(new Set(lines).size).toBe(4);
    expect(ledger.landedOn(red)).toBe(true);
  });

  it('is empty until something happens', () => {
    expect(new TaskLedger().render(1600)).toBe('');
  });
});

describe('the route ledger', () => {
  const page = (url: string, text = '') => ({ url, text });

  it('tells a site search, a filter, a category listing, an address and a web search apart', () => {
    const home = page('https://shop.test/');
    const results = page('https://shop.test/search?q=Blue+Kettle', '24 results');
    expect(routeOf('click_element', home, results)).toMatchObject({ kind: 'site_search', place: 'shop.test/search', query: 'blue kettle', count: 24 });
    expect(routeOf('click_element', results, page('https://shop.test/search?q=Blue+Kettle&colour=blue', '3 results'))).toMatchObject({
      kind: 'facet',
      params: 'colour=blue',
      count: 3,
    });
    // A filter applied without a new address shows itself in the count the listing states.
    expect(routeOf('click_element', page('https://shop.test/c/kettles', '24 items'), page('https://shop.test/c/kettles', '3 items'))).toMatchObject({ kind: 'facet' });
    expect(routeOf('click_element', home, page('https://shop.test/c/kettles', '24 items'))).toMatchObject({ kind: 'category' });
    expect(routeOf('go_to_url', home, page('https://shop.test/help'))).toMatchObject({ kind: 'url' });
    expect(routeOf('search_web', home, page('https://duckduckgo.com/?q=blue+kettle'))).toMatchObject({ kind: 'web_search', query: 'blue kettle' });
  });

  it('is not a route when the page only scrolled, was read or was left', () => {
    const results = page('https://shop.test/search?q=kettle', '24 results');
    expect(routeOf('scroll', results, results)).toBeNull();
    expect(routeOf('read_page', results, results)).toBeNull();
    expect(routeOf('go_back', results, page('https://shop.test/'))).toBeNull();
    // Opening an item is not a route: the page it opens states no result count.
    expect(routeOf('click_element', results, page('https://shop.test/p/12345', 'Blue Kettle £20'))).toBeNull();
  });

  it('counts the same route again, keeps its newest outcome and renders it before everything else', () => {
    const ledger = new TaskLedger();
    ledger.visited('shop.test/', 'Home');
    ledger.recordRoute('click_element', page('https://shop.test/'), page('https://shop.test/search?q=blue+kettle', 'No results found'));
    ledger.recordRoute('go_to_url', page('https://shop.test/'), page('https://shop.test/search?q=blue%20kettle', 'No results found'));
    ledger.recordRoute('click_element', page('https://shop.test/'), page('https://shop.test/c/kettles', '12 results'));

    expect(ledger.routes()).toHaveLength(2);
    expect(ledger.routes()[0]).toMatchObject({ kind: 'site_search', times: 2, count: 0 });
    // A goal naming a route already tried keys the repeat count on that route, whatever words it uses.
    expect(ledger.routeNamedIn('Look up blue kettle once more with the site search')).toBe('site_search|shop.test/search|blue kettle|');
    expect(ledger.routeNamedIn('Open the kettles category page')).toBeUndefined();

    const lines = ledger.render(1600).split('\n');
    expect(lines[0]).toBe('- route site_search shop.test/search "blue kettle" x2: no results');
    expect(lines[1]).toBe('- route category shop.test/c/kettles: 12 results');
    expect(lines[2]).toContain('seen shop.test/');
  });
});

describe('return points', () => {
  it('keeps where a finding was saved and where a requirement was applied, newest first', () => {
    const ledger = new TaskLedger();
    ledger.recordRoute(
      'click_element',
      { url: 'https://shop.test/', text: '' },
      { url: 'https://shop.test/search?q=kettle', text: '12 results' },
    );
    ledger.returnPoint('https://shop.test/search?q=kettle&price=0-20', 'fp1', 'applied: price under £20');
    ledger.findingSaved('https://shop.test/p/12', 'fp2', 'the kettle costs £18');

    expect(ledger.routes()[0].note).toBe('gave a finding');
    expect(ledger.returnPoints()).toHaveLength(2);
    expect(ledger.renderReturnPoints({ url: 'https://shop.test/p/12', fingerprint: 'fp2' }, 500).split('\n')).toEqual([
      '- https://shop.test/p/12 — finding: the kettle costs £18 (you are here)',
      '- https://shop.test/search?q=kettle&price=0-20 — applied: price under £20',
    ]);
    // Back at the address, but the page is not the page it was.
    expect(ledger.renderReturnPoints({ url: 'https://shop.test/p/12', fingerprint: 'other' }, 500)).toContain('(you are here, and the page has changed since)');
  });
});

const page = (url: string, title: string): PageSpec => ({ url, title, elements: [{ text: 'Next' }] });

describe('the agent writing to the ledger', () => {
  it('records the pages it landed on and shows them to both agents', async () => {
    const h = createHarness({
      pages: [page('https://shop.test/a', 'Page A'), page('https://shop.test/b', 'Page B')],
      planner: Array(6).fill(plan()),
      navigator: [call('click_element', { index: 0, commits: 'none', target: '' }), done('Finished')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);

    const said = h.llm.requests.map(request => textOf(request.messages)).join('\n');
    expect(said).toContain('[ALREADY TRIED]');
    expect(said).toContain('shop.test/b');
    expect(h.executor.getContext().ledger.all().some(entry => entry.kind === 'visit')).toBe(true);
  });

  it.each([
    ['click_element', { index: 0, commits: 'none', target: 'Shop' }, true],
    ['go_back', {}, false],
  ] as const)('tells the navigator it is back on a page it already had, unless it went back on purpose (%s)', async (name, args, told) => {
    const h = createHarness({
      pages: [page('https://shop.test/a', 'Page A'), page('https://shop.test/b', 'Page B'), page('https://shop.test/a', 'Page A')],
      planner: Array(8).fill(plan()),
      navigator: [call('click_element', { index: 0, commits: 'none', target: 'Wine' }), call(name, args), done('Finished')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);

    const said = h.llm.requests.map(request => textOf(request.messages)).join('\n');
    expect(said.includes('You already had this page') && said.includes('click_element "Wine"')).toBe(told);
  });

  it('records a page it went back from as a dead end', async () => {
    const h = createHarness({
      pages: [page('https://shop.test/a', 'Page A'), page('https://shop.test/b', 'Page B')],
      planner: Array(6).fill(plan()),
      navigator: [call('go_back', {}), done('Finished')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);

    const deadEnds = h.executor.getContext().ledger.all().filter(entry => entry.kind === 'dead_end');
    expect(deadEnds).toHaveLength(1);
    expect(deadEnds[0].subject).toContain('shop.test/a');
    expect(h.llm.requests.map(request => textOf(request.messages)).join('\n')).toContain('dead end shop.test/a');
  });

  it('records the route a search took and what it gave', async () => {
    const h = createHarness({
      pages: [
        page('https://shop.test/', 'Shop'),
        { url: 'https://shop.test/search?q=blue+kettle', title: 'Search', text: ['No results found'], elements: [{ text: 'Next' }] },
      ],
      planner: Array(6).fill(plan()),
      navigator: [call('click_element', { index: 0, commits: 'none', target: '' }), done('Finished')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);

    const routes = h.executor.getContext().ledger.routes();
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ kind: 'site_search', query: 'blue kettle', count: 0 });
    expect(h.llm.requests.map(request => textOf(request.messages)).join('\n')).toContain('route site_search shop.test/search "blue kettle": no results');
  });

  it('records a refused action with its reason', async () => {
    const h = createHarness({
      pages: [page('https://shop.test/a', 'Page A')],
      planner: Array(8).fill(plan()),
      // An index the page read never showed is refused by the navigator's own guard.
      navigator: [call('click_element', { index: 44, commits: 'none', target: '' }), done('Finished')],
    });
    const execution = h.executor.execute();
    await until(() => h.llm.remaining('navigator') === 0);
    await h.executor.cancel();
    await settle(execution);

    const refusals = h.executor.getContext().ledger.all().filter(entry => entry.kind === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].subject).toBe('click_element');
  });
});
