import { describe, expect, it } from 'vitest';
import { renderResults, searchService } from '../services';

const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
const recorder = (status: number, body: unknown) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return reply(status, body)();
  }) as unknown as typeof fetch;
  return { calls, fetcher };
};

describe('search services', () => {
  it('reads Brave results and sends the key in its header', async () => {
    const { calls, fetcher } = recorder(200, { web: { results: [{ title: 'Eiffel Tower', url: 'https://en.wikipedia.org/wiki/Eiffel_Tower', description: 'Completed in 1889' }] } });
    const results = await searchService('brave', ' key-1 ', 'eiffel tower', undefined, fetcher);
    expect(results).toEqual([{ title: 'Eiffel Tower', url: 'https://en.wikipedia.org/wiki/Eiffel_Tower', snippet: 'Completed in 1889' }]);
    expect(calls[0].url).toContain('api.search.brave.com/res/v1/web/search?q=eiffel%20tower');
    expect((calls[0].init?.headers as Record<string, string>)['X-Subscription-Token']).toBe('key-1');
  });

  it('reads Tavily and Exa results', async () => {
    const tavily = recorder(200, { results: [{ title: 'T', url: 'https://t.test/a', content: 'tavily text' }] });
    expect(await searchService('tavily', 'k', 'q', undefined, tavily.fetcher)).toEqual([{ title: 'T', url: 'https://t.test/a', snippet: 'tavily text' }]);
    expect((tavily.calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer k');
    const exa = recorder(200, { results: [{ title: 'E', url: 'https://e.test/b', highlights: ['one', 'two'] }] });
    expect(await searchService('exa', 'k', 'q', undefined, exa.fetcher)).toEqual([{ title: 'E', url: 'https://e.test/b', snippet: 'one … two' }]);
    expect(JSON.parse(String(exa.calls[0].init?.body))).toMatchObject({ query: 'q', numResults: 8 });
  });

  it('says plainly why a service cannot be used, and drops results that are not web addresses', async () => {
    await expect(searchService('brave', '', 'q')).rejects.toThrow('no brave API key is set');
    await expect(searchService('brave', 'k', 'q', undefined, recorder(401, {}).fetcher)).rejects.toThrow('refused the API key');
    await expect(searchService('tavily', 'k', 'q', undefined, recorder(429, {}).fetcher)).rejects.toThrow('quota');
    const odd = recorder(200, { results: [{ title: 'x', url: 'javascript:alert(1)' }] });
    expect(await searchService('exa', 'k', 'q', undefined, odd.fetcher)).toEqual([]);
  });

  it('numbers the results with their addresses', () => {
    expect(renderResults('Exa', 'q', [{ title: 'A', url: 'https://a.test', snippet: 's' }])).toContain('1. A\n   https://a.test\n   s');
    expect(renderResults('Exa', 'q', [])).toBe('Exa found nothing for "q".');
  });
});
