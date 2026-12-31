/** When a page counts as ready to read, how far a click scrolls to reach its target, and what the firewall stops. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => ({
  connect: vi.fn(),
  ExtensionTransport: { connectTab: vi.fn() },
}));

import * as puppeteer from 'puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js';
import Page, { isBackgroundRequest, pointerTarget, scrollPastSticky } from '../page';
import { DOMElementNode } from '../dom/views';
import { URLNotAllowedError, type BrowserContextConfig } from '../views';
import type { IBrowserAdapter } from '../../adapters/IBrowserAdapter';

type Listener = (value: unknown) => void;
const START = 'https://shop.example/';
const node = () => new DOMElementNode({ tagName: 'a', xpath: null, attributes: {}, children: [], isVisible: true });

/** A page with a fake puppeteer page behind it: its listeners, its frames, and what they answer. */
function connected(config: Partial<BrowserContextConfig> = {}, adapter: Record<string, unknown> = {}) {
  const page = new Page(7, START, 'Shop', config, {
    getTab: vi.fn().mockResolvedValue({ url: START, title: 'Shop' }),
    addTabCreatedListener: vi.fn(),
    removeTabCreatedListener: vi.fn(),
    sendTabMessage: vi.fn().mockRejectedValue(new Error('no overlay')),
    ...adapter,
  } as unknown as IBrowserAdapter);
  const listeners = new Map<string, Listener>();
  const main = { detached: false, url: () => START, evaluate: vi.fn(async (): Promise<unknown> => 40), _id: 'main', client: { on: vi.fn(), send: vi.fn(async () => ({})) } };
  const frames: Array<Partial<typeof main>> = [main];
  const fake = {
    on: (name: string, listener: Listener) => listeners.set(name, listener),
    off: (name: string) => listeners.delete(name),
    frames: () => frames,
    mainFrame: () => main,
    url: () => START,
    evaluate: vi.fn(),
    goto: vi.fn(),
    reload: vi.fn(),
  };
  const internals = page as unknown as {
    _puppeteerPage: unknown;
    _waitForStableNetwork(): Promise<boolean>;
    _waitForDomStability(): Promise<void>;
  };
  internals._puppeteerPage = fake;
  return { page, internals, fake, main, frames, listeners };
}

const request = (url: string, type = 'fetch') => ({ url: () => url, resourceType: () => type, headers: () => ({}) });

describe('the wait for a quiet network', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const waitedFor = async (during: (emit: (name: string, value: unknown) => void) => void) => {
    const { internals, listeners } = connected();
    const startedAt = Date.now();
    const waiting = internals._waitForStableNetwork().then(timedOut => ({ timedOut, ms: Date.now() - startedAt }));
    await vi.advanceTimersByTimeAsync(50);
    during((name, value) => listeners.get(name)?.(value));
    await vi.advanceTimersByTimeAsync(5000);
    expect(listeners.size).toBe(0);
    return waiting;
  };

  it('ends when a request fails, instead of holding for an answer that never comes', async () => {
    const { timedOut, ms } = await waitedFor(emit => {
      const blocked = request('https://api.shop.example/offers');
      emit('request', blocked);
      emit('requestfailed', blocked);
    });
    expect(timedOut).toBe(false);
    expect(ms).toBeLessThan(500);
  });

  it('does not wait for images, but still waits for data', async () => {
    expect((await waitedFor(emit => emit('request', request('https://shop.example/hero.jpg', 'image')))).ms).toBeLessThan(500);
    expect((await waitedFor(emit => emit('request', request('https://shop.example/api/products', 'xhr')))).timedOut).toBe(true);
  });

  it('knows ad and session-recording requests, and no ordinary ones', () => {
    expect(isBackgroundRequest('https://r.clarity.ms/collect')).toBe(true);
    expect(isBackgroundRequest('https://www.google.com/ccm/collect?x=1')).toBe(true);
    expect(isBackgroundRequest('https://www.google.com/search?q=wine')).toBe(false);
  });
});

describe('the check that the page holds still', () => {
  const probes = async (setup: ReturnType<typeof connected>) => {
    setup.main.evaluate.mockClear();
    await setup.internals._waitForDomStability();
    return setup.main.evaluate.mock.calls.length;
  };

  it('takes one probe when an earlier read saw the same count, and starts over after an action', async () => {
    const setup = connected();
    expect(await probes(setup)).toBeGreaterThanOrEqual(3);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await probes(setup)).toBe(1);
    setup.page.invalidateCache();
    expect(await probes(setup)).toBeGreaterThanOrEqual(3);
  });

  it('keeps waiting while the page grows', async () => {
    const setup = connected();
    await probes(setup);
    let count = 40;
    setup.main.evaluate.mockImplementation(async () => (count < 44 ? ++count : count));
    expect(await probes(setup)).toBeGreaterThanOrEqual(6);
  });

  it('does not ask a frame that has no address yet, which would never answer', async () => {
    const setup = connected();
    const lazy = { detached: false, url: () => '', evaluate: vi.fn(() => new Promise(() => undefined)) };
    setup.frames.push(lazy as never);
    const startedAt = Date.now();
    await setup.internals._waitForDomStability();
    setup.main.evaluate.mockResolvedValueOnce([]).mockResolvedValue('Wine list');
    await expect(setup.page.readPageMarkdown('full')).resolves.toBe('Wine list');
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(lazy.evaluate).not.toHaveBeenCalled();
  });
});

describe('a navigation whose scripts are slow', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const took = async (parsed: boolean) => {
    const { page, fake } = connected();
    fake.goto.mockImplementation(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('Navigation timeout of 15000 ms exceeded')), 15000)));
    fake.evaluate.mockResolvedValue(parsed);
    const startedAt = Date.now();
    const done = page.navigateTo('https://shop.example/slow').then(() => Date.now() - startedAt);
    await vi.advanceTimersByTimeAsync(20000);
    return done;
  };

  it('goes on once the new document is parsed and has held still, and waits as before for one that is not', async () => {
    const early = await took(true);
    expect(early).toBeGreaterThanOrEqual(8000);
    expect(early).toBeLessThan(9000);
    expect(await took(false)).toBe(15000);
  });
});

describe('scrollPastSticky', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** An element `below` px under the top of a box that sticks to the screen until the page is scrolled `release` px. */
  const stuck = (release: number, max: number) => {
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800 });
    let scrolled = 0;
    const root = { parentElement: null, getRootNode: () => ({}), getBoundingClientRect: () => ({ left: 0, top: -scrolled, width: 1000, height: 9000 }) };
    const top = () => 1200 - Math.max(0, scrolled - release);
    const el = {
      parentElement: root,
      getBoundingClientRect: () => ({ left: 0, top: top(), width: 20, height: 20 }),
      scrollIntoView: vi.fn(() => {
        scrolled = Math.min(max, Math.max(0, scrolled + top() + 10 - 400));
      }),
    };
    return { el: el as unknown as Element, scrolls: el.scrollIntoView, top };
  };

  it('scrolls on to where a sidebar taller than the screen lets go', () => {
    const { el, scrolls, top } = stuck(5000, 9000);
    scrollPastSticky(el);
    expect(top()).toBeGreaterThan(0);
    expect(top()).toBeLessThan(800);
    expect(scrolls.mock.calls.length).toBeLessThan(12);
  });

  it('stops when scrolling moves nothing, and does not touch an element on screen', () => {
    const hidden = stuck(5000, 0);
    scrollPastSticky(hidden.el);
    expect(hidden.scrolls).toHaveBeenCalledTimes(1);
    expect(hidden.top()).toBe(1200);
    const shown = { getBoundingClientRect: () => ({ left: 5, top: 5, width: 20, height: 20 }), scrollIntoView: vi.fn() };
    scrollPastSticky(shown as unknown as Element);
    expect(shown.scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('pointerTarget on a visually hidden input', () => {
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const input = (own: ReturnType<typeof box>, label: ReturnType<typeof box> | null) => {
    const labelled = label && { getBoundingClientRect: () => label };
    return { el: { labels: labelled ? [labelled] : [], getBoundingClientRect: () => own } as unknown as Element, label: labelled };
  };

  it('aims at the label of a one-pixel or off-page input, and at an ordinary input itself', () => {
    const tiny = input(box(50, 50, 1, 1), box(60, 50, 120, 20));
    expect(pointerTarget(tiny.el)).toBe(tiny.label);
    const away = input(box(-9999, 50, 16, 16), box(60, 50, 120, 20));
    expect(pointerTarget(away.el)).toBe(away.label);
    const plain = input(box(50, 50, 16, 16), box(70, 50, 120, 20));
    expect(pointerTarget(plain.el)).toBe(plain.el);
  });

  it('aims at the box a dropdown library draws around its hidden input, not at its label', () => {
    const around = { getBoundingClientRect: () => box(40, 40, 200, 32), querySelectorAll: () => [], parentElement: null };
    const thin = { getBoundingClientRect: () => box(50, 50, 2, 20), querySelectorAll: () => [], parentElement: around };
    const labelled = { getBoundingClientRect: () => box(40, 10, 80, 20) };
    const el = { tagName: 'INPUT', getAttribute: () => 'combobox', labels: [labelled], getBoundingClientRect: () => box(50, 50, 1, 1), querySelectorAll: () => [], parentElement: thin };
    expect(pointerTarget(el as unknown as Element)).toBe(around);
  });

  it('does not aim elsewhere when the label is hidden too', () => {
    const { el } = input(box(50, 50, 1, 1), box(0, 0, 0, 0));
    expect(pointerTarget(el)).toBe(el);
  });
});

describe('the firewall', () => {
  const DENIED = 'https://denied.example/login';
  const firewalled = async (adapter: Record<string, unknown> = {}) => {
    const setup = connected({ deniedUrls: ['denied.example'] }, adapter);
    const { page, internals, fake, main } = setup;
    internals._puppeteerPage = null;
    vi.mocked(puppeteer.connect).mockResolvedValue({ pages: async () => [fake], disconnect: vi.fn() } as never);
    await page.attachPuppeteer();
    const paused = main.client.on.mock.calls.find(([name]) => name === 'Fetch.requestPaused')![1] as (event: unknown) => void;
    const ask = (url: string, frameId = 'main') => {
      main.client.send.mockClear();
      paused({ requestId: 'r1', frameId, request: { url } });
      return main.client.send.mock.calls[0] as unknown as [string, unknown];
    };
    return { ...setup, ask };
  };

  it('holds only document requests, and only when lists are set', async () => {
    const { main, page } = await firewalled();
    const enable = ['Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }];
    expect(main.client.send.mock.calls).toContainEqual(enable);
    page.updateConfig({ deniedUrls: [] });
    expect(main.client.send.mock.calls).toContainEqual(['Fetch.disable']);
  });

  it('cancels a denied page before its request leaves, and lets allowed pages and frames go on', async () => {
    const { ask } = await firewalled();
    expect(ask(DENIED)).toEqual(['Fetch.failRequest', { requestId: 'r1', errorReason: 'Aborted' }]);
    expect(ask('https://shop.example/wine')).toEqual(['Fetch.continueRequest', { requestId: 'r1' }]);
    expect(ask(DENIED, 'some-iframe')).toEqual(['Fetch.continueRequest', { requestId: 'r1' }]);
  });

  it('reports a redirect to a denied address as the refusal, not as a network error', async () => {
    const { page, fake, ask } = await firewalled();
    fake.goto.mockImplementation(async () => {
      ask(DENIED);
      throw new Error('net::ERR_ABORTED at https://shop.example/out');
    });
    const going = page.navigateTo('https://shop.example/out');
    await expect(going).rejects.toBeInstanceOf(URLNotAllowedError);
    await expect(going).rejects.toThrow(`URL: ${DENIED} is not allowed`);
  });

  it("tells the read after the agent's click once, and only stops what the page tries on its own", async () => {
    const { page, ask } = await firewalled({ executeScript: vi.fn().mockResolvedValue([]) });
    ask(DENIED);
    await expect(page._updateState()).rejects.not.toBeInstanceOf(URLNotAllowedError);
    await page.evaluateExpression('document.links[0].click()', 100).catch(() => undefined);
    ask(DENIED);
    await expect(page._updateState()).rejects.toThrow(`URL: ${DENIED} is not allowed`);
    await expect(page._updateState()).rejects.not.toBeInstanceOf(URLNotAllowedError);
  });

  it('closes a denied tab that a click opened, and keeps an allowed one', async () => {
    const clicked = async (pendingUrl: string) => {
      let created: ((tab: unknown) => void) | undefined;
      const removeTab = vi.fn().mockResolvedValue(undefined);
      const { page } = connected(
        { deniedUrls: ['denied.example'] },
        { addTabCreatedListener: vi.fn(listener => (created = listener)), getTab: vi.fn().mockResolvedValue({ id: 99, pendingUrl }), removeTab },
      );
      const target = {
        scrollIntoView: vi.fn(),
        evaluate: vi.fn().mockResolvedValue(null),
        boundingBox: vi.fn().mockResolvedValue(null),
        clickablePoint: vi.fn().mockResolvedValue({ x: 5, y: 5 }),
      };
      Object.assign(page, {
        _requireHandle: vi.fn().mockResolvedValue({ evaluateHandle: async () => ({ asElement: () => target }) }),
        _pageClient: () => ({ send: vi.fn(async (_method: string, { type }: { type: string }) => void (type === 'mouseReleased' && created?.({ id: 99, openerTabId: 7 }))) }),
      });
      return { outcome: page.clickNode(node()), removeTab, target };
    };
    const denied = await clicked(DENIED);
    await expect(denied.outcome).rejects.toBeInstanceOf(URLNotAllowedError);
    expect(denied.removeTab).toHaveBeenCalledWith(99);
    const allowed = await clicked('https://shop.example/item');
    await expect(allowed.outcome).resolves.toMatchObject({ newTabId: 99 });
    expect(allowed.removeTab).not.toHaveBeenCalled();
    // Every gesture also scrolls on when one scroll was not enough.
    expect(allowed.target.evaluate).toHaveBeenCalledWith(scrollPastSticky);
  });
});

describe('attaching', () => {
  it('is done once for callers that ask at the same time', async () => {
    const { page, internals, fake } = connected();
    internals._puppeteerPage = null;
    vi.mocked(puppeteer.connect).mockClear();
    vi.mocked(puppeteer.connect).mockResolvedValue({ pages: async () => [fake], disconnect: vi.fn() } as never);
    await expect(Promise.all([page.attachPuppeteer(), page.attachPuppeteer()])).resolves.toEqual([true, true]);
    expect(puppeteer.connect).toHaveBeenCalledTimes(1);
  });
});
