/**
 * Search services the user can add a key for. Each returns results as data: titles, addresses and a snippet, so the
 * agent reads the results without loading a results page (no captcha, no ads). Bing's public API was retired in August
 * 2025 and is not offered.
 */
export type SearchService = 'brave' | 'tavily' | 'exa';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const RESULTS = 8;

async function readJson(response: Response, service: string): Promise<unknown> {
  if (response.status === 401 || response.status === 403) throw new Error(`${service} refused the API key (${response.status})`);
  if (response.status === 429) throw new Error(`${service} rate limit or quota reached (429)`);
  if (!response.ok) throw new Error(`${service} answered ${response.status}`);
  return response.json();
}

const text = (value: unknown, max = 300) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** The service's results for a query; throws with a plain reason when the service cannot be used. */
export async function searchService(service: SearchService, key: string, query: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<SearchResult[]> {
  if (!key.trim()) throw new Error(`no ${service} API key is set`);
  let items: SearchResult[];
  if (service === 'brave') {
    const response = await fetcher(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${RESULTS}`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key.trim() },
      signal,
    });
    const data = (await readJson(response, 'Brave Search')) as { web?: { results?: Array<Record<string, unknown>> } };
    items = (data.web?.results ?? []).map(item => ({ title: text(item.title, 200), url: text(item.url, 500), snippet: text(item.description) }));
  } else if (service === 'tavily') {
    const response = await fetcher('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.trim()}` },
      body: JSON.stringify({ query, max_results: RESULTS }),
      signal,
    });
    const data = (await readJson(response, 'Tavily')) as { results?: Array<Record<string, unknown>> };
    items = (data.results ?? []).map(item => ({ title: text(item.title, 200), url: text(item.url, 500), snippet: text(item.content) }));
  } else {
    const response = await fetcher('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key.trim() },
      body: JSON.stringify({ query, numResults: RESULTS, contents: { highlights: true } }),
      signal,
    });
    const data = (await readJson(response, 'Exa')) as { results?: Array<Record<string, unknown>> };
    items = (data.results ?? []).map(item => ({
      title: text(item.title, 200),
      url: text(item.url, 500),
      snippet: text(Array.isArray(item.highlights) ? item.highlights.join(' … ') : item.text),
    }));
  }
  return items.filter(item => /^https?:\/\//i.test(item.url));
}

/** Results as the model reads them: numbered, each with its address, all of it untrusted page content. */
export function renderResults(service: string, query: string, results: SearchResult[]): string {
  if (results.length === 0) return `${service} found nothing for "${query}".`;
  return [
    `${service} results for "${query}" (open one with go_to_url; these addresses may be opened like links on a page):`,
    ...results.map((item, i) => `${i + 1}. ${item.title || item.url}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ''}`),
  ].join('\n');
}
