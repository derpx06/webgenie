import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, createHarness, done, plan, planDone, settle, stubChrome, textOf } from '../../../__tests__/fakes';
import { resetSearchEngineMemory } from '../navigation';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
  resetSearchEngineMemory();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('search_web past a bot check', () => {
  it('moves to the next engine instead of handing the captcha to the user', async () => {
    const h = createHarness({
      task: 'Search for the bridge',
      pages: [
        { url: 'https://example.test/', title: 'Start', text: ['Start page'] },
        { url: 'https://duckduckgo.com/?q=bridge', title: 'DuckDuckGo', text: ['Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.'] },
        { url: 'https://html.duckduckgo.com/html/?q=bridge', title: 'bridge at DuckDuckGo', text: ['Golden Gate Bridge - Wikipedia'] },
      ],
      planner: [plan(), plan(), planDone('Found it'), planDone('Found it')],
      navigator: [[call('search_web', { query: 'bridge' })], [done('Found it')]],
    });
    await settle(h.executor.execute());
    const sent = textOf(h.llm.requests.map(request => request.messages).flat());
    expect(sent).toContain('duckduckgo did not open or showed a bot check, so duckduckgo-html was used');
  });
});

describe('search_web with a search service the user added', () => {
  it('uses the service, and lets the agent open a result like a link', async () => {
    const { searchSettingsStore } = await import('@extension/storage');
    vi.spyOn(searchSettingsStore, 'getSettings').mockResolvedValue({ provider: 'tavily', keys: { brave: '', tavily: 'tvly-k', exa: '' } });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [{ title: 'Golden Gate Bridge', url: 'https://bridges.test/golden-gate', content: 'Opened in 1937' }] }), { status: 200 }));
    const h = createHarness({
      task: 'When did the bridge open?',
      pages: [
        { url: 'https://example.test/', title: 'Start', text: ['Start page'] },
        { url: 'https://bridges.test/golden-gate', title: 'Golden Gate', text: ['Opened in 1937'] },
      ],
      planner: [plan(), plan(), plan(), planDone('1937'), planDone('1937')],
      navigator: [[call('search_web', { query: 'golden gate bridge opened' })], [call('go_to_url', { url: 'https://bridges.test/golden-gate' })], [done('1937')]],
    });
    await settle(h.executor.execute());
    const sent = textOf(h.llm.requests.map(request => request.messages).flat());
    expect(sent).toContain('Tavily results for "golden gate bridge opened"');
    expect(sent).toContain('https://bridges.test/golden-gate');
    expect(sent).not.toContain("nothing in the user's request leads to");
    vi.restoreAllMocks();
  });

  it('falls back to the built-in engines when the service refuses the key', async () => {
    const { searchSettingsStore } = await import('@extension/storage');
    vi.spyOn(searchSettingsStore, 'getSettings').mockResolvedValue({ provider: 'brave', keys: { brave: 'bad', tavily: '', exa: '' } });
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
    const h = createHarness({
      task: 'Search for the bridge',
      pages: [
        { url: 'https://example.test/', title: 'Start', text: ['Start page'] },
        { url: 'https://duckduckgo.com/?q=bridge', title: 'bridge at DuckDuckGo', text: ['Golden Gate Bridge - Wikipedia'] },
      ],
      planner: [plan(), plan(), planDone('Found it'), planDone('Found it')],
      navigator: [[call('search_web', { query: 'bridge' })], [done('Found it')]],
    });
    await settle(h.executor.execute());
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('Web search opened for: bridge');
    vi.restoreAllMocks();
  });
});

describe('search_web when a search page does not load', () => {
  it('moves on instead of reporting a search that left the tab on about:blank', async () => {
    const h = createHarness({
      task: 'Search for the bridge',
      pages: [
        { url: 'about:blank', title: '', text: [] },
        { url: 'about:blank', title: '', text: [] },
        { url: 'https://html.duckduckgo.com/html/?q=bridge', title: 'bridge at DuckDuckGo', text: ['Golden Gate Bridge - Wikipedia'] },
      ],
      planner: [plan(), plan(), planDone('Found it'), planDone('Found it')],
      navigator: [[call('search_web', { query: 'bridge' })], [done('Found it')]],
    });
    await settle(h.executor.execute());
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('duckduckgo did not open or showed a bot check, so duckduckgo-html was used');
  });
});

describe('search engine memory', () => {
  it('starts the next search with the engine that worked, skipping the one that just blocked', async () => {
    const run = async () => {
      const h = createHarness({
        task: 'Search twice',
        pages: [
          { url: 'https://example.test/', title: 'Start', text: ['Start page'] },
          { url: 'https://duckduckgo.com/?q=a', title: 'DuckDuckGo', text: ['Unfortunately, bots use DuckDuckGo too.'] },
          { url: 'https://html.duckduckgo.com/html/?q=a', title: 'a at DuckDuckGo', text: ['Result A'] },
          { url: 'https://html.duckduckgo.com/html/?q=b', title: 'b at DuckDuckGo', text: ['Result B'] },
        ],
        planner: [plan(), plan(), plan(), planDone('ok'), planDone('ok')],
        navigator: [[call('search_web', { query: 'a' })], [call('search_web', { query: 'b' })], [done('ok')]],
      });
      await settle(h.executor.execute());
      return textOf(h.llm.requests.map(request => request.messages).flat());
    };
    const sent = await run();
    expect(sent).toContain('Web search opened for: a (duckduckgo did not open or showed a bot check, so duckduckgo-html was used)');
    expect(sent).toContain('Web search opened for: b');
    expect(sent).not.toContain('Web search opened for: b (');
  });
});
