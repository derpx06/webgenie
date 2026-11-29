import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, createHarness, done, plan, planDone, settle, stubChrome, textOf } from '../../../__tests__/fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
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
    expect(sent).toContain('duckduckgo showed a bot check, so duckduckgo-html was used');
  });
});
