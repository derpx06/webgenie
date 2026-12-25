import { describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));

import { NetworkLog } from '../network-log';
import { noEffectNote, stuckPageNote } from '../page';

const PAGE = 'https://poboxes.shop.test/find?q=1';

describe('a page that stays blank or behind a loading layer', () => {
  it('names the page\'s own requests that were refused or never answered, and only those', () => {
    vi.useFakeTimers();
    const log = new NetworkLog();
    log.started('ok', 'GET', 'https://api.shop.test/ok', 'XHR');
    log.responded('ok', 200, 'application/json');
    log.started('refused', 'POST', 'https://api.shop.test/search?token=abc', 'Fetch');
    log.responded('refused', 403, 'text/html');
    log.started('dropped', 'GET', 'https://api.shop.test/suggest', 'XHR');
    log.failed('dropped', true);
    log.started('picture', 'GET', 'https://api.shop.test/a.png', 'Image');
    log.failed('picture');
    log.started('ad', 'GET', 'https://ads.other.test/x', 'XHR');
    log.failed('ad');
    log.started('hangs', 'GET', 'https://poboxes.shop.test/boxes', 'XHR');
    expect(log.unmet().map(t => t.url)).not.toContain('https://poboxes.shop.test/boxes');
    vi.advanceTimersByTime(9000);
    const note = stuckPageNote(PAGE, 9, log.unmet(), false)!;
    expect(note).toContain('GET https://poboxes.shop.test/boxes (no answer for 9 s)');
    expect(note).toContain('POST https://api.shop.test/search (status 403)');
    expect(note).not.toMatch(/token|suggest|a\.png|other\.test|\/ok/);
    log.newDocument();
    expect(log.unmet()).toEqual([]);
    vi.useRealTimers();
  });

  it('counts a slow new page (a link, a form post) as the answer still on its way', () => {
    const log = new NetworkLog();
    const clicked = Date.now();
    log.newDocument();
    log.started('checkout', 'POST', 'https://poboxes.shop.test/checkout', 'Document');
    expect(log.askedSince(clicked)).toBe(true);
    expect(log.awaiting(clicked, () => true)).toBe(true);
    // Three seconds without an answer is slow, not refused.
    expect(log.unmet(clicked + 3000)).toEqual([]);
  });

  it('says a loaded page is blank when nothing failed, and nothing about one that is only covered', () => {
    expect(stuckPageNote(PAGE, 6, [], true)).toContain('nothing more than this for 6 s');
    expect(stuckPageNote(PAGE, 6, [], false)).toBeNull();
  });

  it('says why a click changed nothing: refused by the site, still on its way, or never sent', () => {
    const refused = [{ method: 'POST', url: 'https://tools.shop.test/locate?z=1', what: 'status 403', at: 1 }];
    expect(noEffectNote(PAGE, refused, true)).toContain('POST https://tools.shop.test/locate (status 403)');
    expect(noEffectNote(PAGE, [], true)).toContain('wait_for it once');
    expect(noEffectNote(PAGE, [], false)).toContain('most likely did nothing');
  });
});
