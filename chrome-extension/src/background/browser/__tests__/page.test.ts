import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => {
  return {};
});

vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => {
  return {
    connect: vi.fn(),
    ExtensionTransport: {
      connectTab: vi.fn(),
    },
  };
});

import Page, { boxMoving, build_initial_state, coverBlocker, getAdaptiveDomRetryDelayMs, needsReload, normalizeKeyCombo, pointerTarget, popupCloser, READ_STATE_CAP_MS, settleSparseRead, suggestionsSettled, toNativeInputValue, typingDelayMs, typingMethod } from '../page';
import { DOMElementNode } from '../dom/views';
import { URLNotAllowedError } from '../views';
import type { IBrowserAdapter } from '../../adapters/IBrowserAdapter';

describe('Page locateElement', () => {
  it('adopts the element by backendNodeId in the frame it was read from', async () => {
    const handle = { isHidden: vi.fn().mockResolvedValue(true), evaluate: vi.fn().mockResolvedValue(true) };
    const adoptInFrame = vi.fn().mockResolvedValue(handle);
    const adoptInMain = vi.fn();
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _puppeteerPage: { mainFrame: () => ({ mainRealm: () => ({ adoptBackendNode: adoptInMain }) }) },
      ensurePuppeteerConnected: vi.fn().mockResolvedValue(undefined),
    });
    const node = new DOMElementNode({
      tagName: 'button',
      xpath: null,
      attributes: {},
      children: [],
      isVisible: true,
      highlightIndex: 3,
      backendNodeId: 42,
      frame: { mainRealm: () => ({ adoptBackendNode: adoptInFrame }) } as unknown as DOMElementNode['frame'],
    });

    await expect(page.locateElement(node)).resolves.toBe(handle);
    expect(adoptInFrame).toHaveBeenCalledWith(42);
    expect(adoptInMain).not.toHaveBeenCalled();
  });

  it('returns null when the node is gone from the page', async () => {
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _puppeteerPage: { mainFrame: () => ({ mainRealm: () => ({ adoptBackendNode: vi.fn().mockRejectedValue(new Error('No node with given id found')) }) }) },
      ensurePuppeteerConnected: vi.fn().mockResolvedValue(undefined),
    });
    const node = new DOMElementNode({ tagName: 'a', xpath: null, attributes: {}, children: [], isVisible: true, backendNodeId: 7 });

    await expect(page.locateElement(node)).resolves.toBeNull();
  });

  it.each(['refused', 'still held by the page'])('takes one fresh read and follows the element by identity when a re-render detached its node (%s)', async how => {
    const handle = { evaluate: vi.fn().mockResolvedValue(true) };
    // The node the read gave out is gone; the same control is back under a new backendNodeId.
    const adopt = vi.fn(async (id: number) => {
      if (id === 7 && how === 'refused') throw new Error('Node is detached from document');
      return id === 7 ? { evaluate: vi.fn().mockResolvedValue(false) } : handle;
    });
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    const attributes = { role: 'combobox', 'aria-label': 'Breed' };
    const replacement = new DOMElementNode({ tagName: 'div', xpath: null, attributes, children: [], isVisible: true, backendNodeId: 99, frameKey: 'main' });
    const getState = vi.fn().mockResolvedValue({ selectorMap: new Map([[0, replacement]]) });
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _puppeteerPage: { mainFrame: () => ({ mainRealm: () => ({ adoptBackendNode: adopt }) }) },
      ensurePuppeteerConnected: vi.fn().mockResolvedValue(undefined),
      getState,
    });
    const node = new DOMElementNode({ tagName: 'div', xpath: null, attributes, children: [], isVisible: true, highlightIndex: 4, backendNodeId: 7, frameKey: 'main' });

    await expect(page.locateElement(node)).resolves.toBe(handle);
    expect(getState).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenLastCalledWith(99);
  });

  it('refuses without naming an index the model was not shown when the fresh read has no match either', async () => {
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    const getState = vi.fn().mockResolvedValue({ selectorMap: new Map() });
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _puppeteerPage: { mainFrame: () => ({ mainRealm: () => ({ adoptBackendNode: vi.fn().mockRejectedValue(new Error('Node is detached from document')) }) }) },
      ensurePuppeteerConnected: vi.fn().mockResolvedValue(undefined),
      getState,
    });
    const node = new DOMElementNode({ tagName: 'a', xpath: null, attributes: { role: 'link', 'aria-label': 'Next' }, children: [], isVisible: true, highlightIndex: 12, backendNodeId: 7 });

    await expect(page.clickNode(node)).rejects.toThrow(/no longer available[\s\S]*Read the page again/);
    await expect(page.clickNode(node)).rejects.not.toThrow(/\b12\b/);
  });
});

describe('Page DOM retry timing', () => {
  it('uses short adaptive retry delays instead of repeated fixed waits', () => {
    expect(getAdaptiveDomRetryDelayMs(1)).toBe(250);
    expect(getAdaptiveDomRetryDelayMs(2)).toBe(500);
    expect(getAdaptiveDomRetryDelayMs(3)).toBe(750);
  });
});

describe('Page state cache', () => {
  const pageState = (url: string) => ({ ...build_initial_state(1, url, 'T') });
  const deferred = () => {
    let resolve!: (value: ReturnType<typeof pageState>) => void;
    const promise = new Promise<ReturnType<typeof pageState>>(r => (resolve = r));
    return { promise, resolve };
  };

  it('does not cache or share a read that an invalidation overtook', async () => {
    const page = new Page(1, 'https://example.com/', 'T', {}, { getTab: vi.fn() } as unknown as IBrowserAdapter);
    const reads = [deferred(), deferred()];
    const readState = vi.fn().mockReturnValueOnce(reads[0].promise).mockReturnValueOnce(reads[1].promise);
    (page as unknown as { _readState: typeof readState })._readState = readState;

    const stale = page.getState();
    page.invalidateCache();
    const fresh = page.getState();
    expect(readState).toHaveBeenCalledTimes(2);

    reads[0].resolve(pageState('https://example.com/old'));
    await stale;
    expect(page.getCachedState()).toBeNull();

    reads[1].resolve(pageState('https://example.com/new'));
    expect((await fresh).url).toBe('https://example.com/new');
    expect(page.getCachedState()?.url).toBe('https://example.com/new');
  });

  /**
   * Two reads in run r3 held their step for 221 s and 192 s and came back with nothing usable. A read that will not
   * finish is reported as unreadable — the prompt turns that into "read it again", not "the page is empty" — while the
   * read itself goes on, so the next one joins it instead of starting a second read of the same page.
   */
  it('stops waiting on a read that will not finish, and hands the finished read to the next caller', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const adapter = { getTab: vi.fn().mockResolvedValue({ url: 'https://slow.test/', title: 'Slow' }) };
    const page = new Page(1, 'https://slow.test/', 'Slow', {}, adapter as unknown as IBrowserAdapter);
    const slow = deferred();
    const readState = vi.fn().mockReturnValue(slow.promise);
    (page as unknown as { _readState: typeof readState })._readState = readState;

    const first = page.getState();
    await vi.advanceTimersByTimeAsync(READ_STATE_CAP_MS + 10);
    const reported = await first;
    expect(reported.unreadable).toBe(true);
    expect(reported.selectorMap.size).toBe(0);
    expect(reported.url).toBe('https://slow.test/');

    // The one that joins it is not held either: it once waited eight minutes on a frozen page. A page whose script
    // answers nothing is called frozen, and the reads after that return in a second instead of the whole cap.
    const evaluate = vi.fn(() => new Promise(() => undefined));
    Object.assign(page as unknown as Record<string, unknown>, { _puppeteerPage: { evaluate } });
    const joined = page.getState();
    await vi.advanceTimersByTimeAsync(READ_STATE_CAP_MS + 1010);
    expect(await joined).toMatchObject({ unreadable: true, frozen: true });
    const quick = page.getState();
    await vi.advanceTimersByTimeAsync(1010);
    expect(await quick).toMatchObject({ frozen: true });
    evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    (page as unknown as { _generation: number })._generation--;

    // The read is still the pending one, so nothing starts a second read of the same page.
    const second = page.getState();
    expect(readState).toHaveBeenCalledTimes(1);
    slow.resolve(pageState('https://slow.test/'));
    expect((await second).url).toBe('https://slow.test/');
    vi.useRealTimers();
  });

  it('serves the cache only while the tab is still on the cached URL', async () => {
    const adapter = { getTab: vi.fn().mockResolvedValue({ url: 'https://example.com/a' }) };
    const page = new Page(1, 'https://example.com/a', 'T', {}, adapter as unknown as IBrowserAdapter);
    (page as unknown as { _readState: unknown })._readState = vi.fn()
      .mockResolvedValueOnce(pageState('https://example.com/a'))
      .mockResolvedValueOnce(pageState('https://example.com/b'));

    await page.getState();
    expect((await page.getCurrentState()).url).toBe('https://example.com/a');

    adapter.getTab.mockResolvedValue({ url: 'https://example.com/b' });
    expect((await page.getCurrentState()).url).toBe('https://example.com/b');
  });
});

describe('Page firewall', () => {
  it('refuses to read a page whose live URL is not allowed and leaves it', async () => {
    const adapter = { getTab: vi.fn().mockResolvedValue({ url: 'file:///etc/passwd', title: 'passwd' }) };
    const page = new Page(1, 'https://ok.example/', 'OK', {}, adapter as unknown as IBrowserAdapter);
    const goto = vi.fn().mockResolvedValue(null);
    Object.assign(page as unknown as Record<string, unknown>, { _puppeteerPage: { goto, url: () => 'file:///etc/passwd' } });

    await expect(page._updateState()).rejects.toBeInstanceOf(URLNotAllowedError);
    expect(goto).toHaveBeenCalledWith('about:blank');
  });
});

describe('A navigation that met an error page', () => {
  const navigating = (goto: ReturnType<typeof vi.fn>) => {
    const page = new Page(1, 'https://ok.example/', 'OK', {}, { getTab: vi.fn().mockResolvedValue({ url: 'https://ok.example/' }) } as unknown as IBrowserAdapter);
    const reload = vi.fn().mockResolvedValue(null);
    Object.assign(page as unknown as Record<string, unknown>, {
      _puppeteerPage: { goto, reload, url: () => 'https://ok.example/' },
      ensurePuppeteerConnected: async () => undefined,
    });
    return { page, reload };
  };

  it('is reloaded once on a 503 and on a transient network error, before the model reads the page', async () => {
    const server = navigating(vi.fn().mockResolvedValue({ status: () => 503 }));
    await server.page.navigateTo('https://ok.example/');
    expect(server.reload).toHaveBeenCalledTimes(1);

    const network = navigating(vi.fn().mockRejectedValue(new Error('net::ERR_CONNECTION_RESET at https://ok.example/')));
    await network.page.navigateTo('https://ok.example/');
    expect(network.reload).toHaveBeenCalledTimes(1);
  });

  it('is left alone when the page answered normally, and the error stands when the reload fails too', async () => {
    const ok = navigating(vi.fn().mockResolvedValue({ status: () => 200 }));
    await ok.page.navigateTo('https://ok.example/');
    expect(ok.reload).not.toHaveBeenCalled();

    const broken = navigating(vi.fn().mockRejectedValue(new Error('net::ERR_CONNECTION_RESET')));
    broken.reload.mockRejectedValue(new Error('net::ERR_CONNECTION_RESET'));
    await expect(broken.page.navigateTo('https://ok.example/')).rejects.toThrow('ERR_CONNECTION_RESET');
  });

  it('never retries an address that answers the same way twice', () => {
    expect(needsReload(undefined, 'net::ERR_NAME_NOT_RESOLVED')).toBe(false);
    expect(needsReload(404)).toBe(false);
    expect(needsReload(429)).toBe(true);
  });
});

describe('normalizeKeyCombo', () => {
  it.each([
    ['Enter', [], 'Enter'],
    ['esc', [], 'Escape'],
    ['PAGE_DOWN', [], 'PageDown'],
    ['page down', [], 'PageDown'],
    ['F5', [], 'F5'],
    ['space', [], 'Space'],
    [' ', [], 'Space'],
    ['ctrl+a', ['Control'], 'a'],
    ['Control+Shift+T', ['Control', 'Shift'], 'T'],
    ['cmd+c', ['Meta'], 'c'],
    ['Control++', ['Control'], '+'],
  ])('%s', (combo, modifiers, key) => {
    expect(normalizeKeyCombo(combo)).toEqual({ modifiers, key });
  });

  it('rejects unknown keys and modifiers with the allowed names', () => {
    expect(() => normalizeKeyCombo('Hyper')).toThrow(/Unknown key "Hyper".*PageDown/);
    expect(() => normalizeKeyCombo('Hyper+a')).toThrow(/Unknown modifier "Hyper"/);
  });
});

describe('Page with an open dialog', () => {
  it('does not inject scripts into the page, which would block until the dialog closes', async () => {
    const adapter = { executeScript: vi.fn() };
    const page = new Page(1, 'https://example.com/', 'Example', {}, adapter as unknown as IBrowserAdapter);
    Object.assign(page as unknown as Record<string, unknown>, { _pendingDialog: { type: () => 'confirm' } });

    await page.removeHighlight();

    expect(adapter.executeScript).not.toHaveBeenCalled();
  });
});

describe('Page read retries', () => {
  it('accepts a read with text but no interactive elements instead of retrying it', async () => {
    const adapter = { getTab: vi.fn().mockResolvedValue({ url: 'https://example.com/done', title: 'Done' }) };
    const page = new Page(1, 'https://example.com/done', 'Done', {}, adapter as unknown as IBrowserAdapter);
    const textOnly = build_initial_state(1, 'https://example.com/done', 'Done');
    textOnly.elementTree.children.push(new DOMElementNode({ tagName: 'h1', xpath: null, attributes: {}, children: [], isVisible: true }));
    const updateState = vi.fn().mockResolvedValue(textOnly);
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _lastReadUrl: 'https://example.com/done',
      _updateState: updateState,
      _waitForDomStability: vi.fn().mockResolvedValue(undefined),
    });

    const state = await page.getState();

    expect(state.url).toBe('https://example.com/done');
    expect(updateState).toHaveBeenCalledTimes(1);
  });
});

describe('settleSparseRead', () => {
  const read = (size: number) => ({ size, selectorMap: new Map(Array.from({ length: size }, (_, i) => [i, i])) });
  const fast = { maxWaitMs: 200, intervalMs: 5 };

  it('reads again after a navigation until the controls appear', async () => {
    const reads = vi.fn().mockResolvedValueOnce(read(0)).mockResolvedValueOnce(read(1)).mockResolvedValueOnce(read(12));
    const state = await settleSparseRead(read(0), reads, vi.fn().mockResolvedValue(false), { justNavigated: true, ...fast });
    expect(state.size).toBe(12);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('costs one re-read for a loaded page that really has almost no controls', async () => {
    const reads = vi.fn().mockResolvedValue(read(1));
    const state = await settleSparseRead(read(1), reads, vi.fn().mockResolvedValue(false), { justNavigated: true, ...fast });
    expect(state.size).toBe(1);
    expect(reads).toHaveBeenCalledTimes(1);

    const none = vi.fn().mockResolvedValue(read(0));
    await settleSparseRead(read(0), none, vi.fn().mockResolvedValue(false), { justNavigated: true, ...fast });
    expect(none).toHaveBeenCalledTimes(2);
  });

  it('waits while the document loads, within the time limit', async () => {
    const reads = vi.fn().mockResolvedValue(read(0));
    const startedAt = Date.now();
    await settleSparseRead(read(0), reads, vi.fn().mockResolvedValue(true), { justNavigated: false, ...fast });
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(reads.mock.calls.length).toBeGreaterThan(3);
  });

  it('does not wait for a loaded page read without a navigation, or for a page with controls', async () => {
    const reads = vi.fn();
    await settleSparseRead(read(0), reads, vi.fn().mockResolvedValue(false), { justNavigated: false, ...fast });
    await settleSparseRead(read(3), reads, vi.fn().mockResolvedValue(true), { justNavigated: true, ...fast });
    expect(reads).not.toHaveBeenCalled();
  });

  it('keeps the read it has when a re-read fails', async () => {
    const reads = vi.fn().mockResolvedValue(null);
    const first = read(0);
    await expect(settleSparseRead(first, reads, vi.fn().mockResolvedValue(true), { justNavigated: true, ...fast })).resolves.toBe(first);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe('Page read right after a navigation', () => {
  it('does not report a transient blank read when a read shortly after has content', async () => {
    const adapter = { getTab: vi.fn().mockResolvedValue({ url: 'https://example.com/results', title: 'Results' }) };
    const page = new Page(1, 'https://example.com/', 'Home', {}, adapter as unknown as IBrowserAdapter);
    const blank = build_initial_state(1, 'https://example.com/results', 'Results');
    blank.elementTree.children.push(new DOMElementNode({ tagName: 'div', xpath: null, attributes: {}, children: [], isVisible: true }));
    const full = build_initial_state(1, 'https://example.com/results', 'Results');
    full.elementTree.children.push(new DOMElementNode({ tagName: 'div', xpath: null, attributes: {}, children: [], isVisible: true }));
    for (let i = 0; i < 5; i++) {
      full.selectorMap.set(i, new DOMElementNode({ tagName: 'a', xpath: null, attributes: {}, children: [], isVisible: true, highlightIndex: i }));
    }
    const updateState = vi.fn().mockResolvedValueOnce(blank).mockResolvedValue(full);
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _lastReadUrl: 'https://example.com/',
      _updateState: updateState,
      waitForPageAndFramesLoad: vi.fn().mockResolvedValue(undefined),
      _waitForDomStability: vi.fn().mockResolvedValue(undefined),
    });

    const state = await page.getState();

    expect(state.selectorMap.size).toBe(5);
    expect(updateState).toHaveBeenCalledTimes(2);
  });
});

describe('Page click that opens a tab', () => {
  const clickable = (onRelease: () => void, adapter: Record<string, unknown>) => {
    const page = new Page(7, 'https://example.com/', 'Example', {}, adapter as unknown as IBrowserAdapter);
    const target = {
      scrollIntoView: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(null),
      clickablePoint: vi.fn().mockResolvedValue({ x: 5, y: 5 }),
    };
    const handle = { evaluateHandle: vi.fn().mockResolvedValue({ asElement: () => target }) };
    const client = {
      send: vi.fn(async (_method: string, params: { type: string }) => {
        if (params.type === 'mouseReleased') onRelease();
      }),
    };
    Object.assign(page as unknown as Record<string, unknown>, {
      _puppeteerPage: { evaluate: vi.fn().mockResolvedValue(undefined) },
      _pageClient: () => client,
    });
    return { page, handle };
  };

  /**
   * The on-page cursor is aimed from the element list the model was shown, and the gesture scrolls the element into
   * view before it clicks: without a correction the cursor presses where the element used to be (a live screenshot
   * showed it a field's height above the field it was opening).
   */
  describe('the cursor is told where the element really is', () => {
    const aiming = (box: { x: number; y: number; width: number; height: number } | null, coverBlocker: unknown = null) => {
      const sent: unknown[] = [];
      const adapter = {
        addTabCreatedListener: vi.fn(),
        removeTabCreatedListener: vi.fn(),
        sendTabMessage: vi.fn(async (_tabId: number, message: unknown) => void sent.push(message)),
      };
      const { page, handle } = clickable(() => undefined, adapter);
      const target = (handle.evaluateHandle as ReturnType<typeof vi.fn>).mock.results;
      void target;
      return { page, handle, adapter, sent, box, coverBlocker };
    };

    const withTarget = async (fixture: Awaited<ReturnType<typeof aiming>>, order: string[] = []) => {
      const target = (await fixture.handle.evaluateHandle()).asElement() as Record<string, ReturnType<typeof vi.fn>>;
      target.scrollIntoView = vi.fn(async () => void order.push('scroll'));
      target.evaluate = vi.fn(async (fn: unknown) => {
        if (String(fn).includes('scrollX')) return [0, 0];
        return fixture.coverBlocker;
      });
      target.boundingBox = vi.fn(async () => {
        order.push('box');
        return fixture.box;
      });
      target.clickablePoint = vi.fn(async () => {
        order.push('point');
        return { x: 5, y: 5 };
      });
      Object.assign(fixture.page, { _requireHandle: vi.fn().mockResolvedValue(fixture.handle) });
      return target;
    };

    const node = () => new DOMElementNode({ tagName: 'button', xpath: null, attributes: {}, children: [], isVisible: true });

    it('sends the box the element has after the scroll, in viewport pixels', async () => {
      const fixture = aiming({ x: 1027, y: 562, width: 291, height: 56 });
      await withTarget(fixture);
      await fixture.page.clickNode(node());
      expect(fixture.sent).toEqual([{ type: 'AGENT_POINTER', rect: { x: 1027, y: 562, w: 291, h: 56 }, point: { x: 5, y: 5 } }]);
    });

    it('sends it only once the gesture has scrolled to the element', async () => {
      const order: string[] = [];
      const fixture = aiming({ x: 10, y: 20, width: 30, height: 40 });
      await withTarget(fixture, order);
      await fixture.page.clickNode(node());
      expect(order.indexOf('scroll')).toBeLessThan(order.indexOf('box'));
    });

    it('tells the cursor the exact point the browser clicks, which is not the centre of the box, before it clicks', async () => {
      const order: string[] = [];
      const fixture = aiming({ x: 100, y: 100, width: 400, height: 60 });
      const target = await withTarget(fixture, order);
      // The browser picks the first line of a wrapped link, not the middle of its box.
      target.clickablePoint = vi.fn(async () => ({ x: 130, y: 112 }));
      const send = vi.fn<(method: string, params: { x: number; y: number }) => Promise<undefined>>(async () => undefined);
      Object.assign(fixture.page, { _pageClient: () => ({ send }) });
      fixture.adapter.sendTabMessage = vi.fn(async (_tab: number, message: unknown) => void order.push(`aim ${JSON.stringify((message as { point: unknown }).point)}`));
      await fixture.page.clickNode(node());
      expect(order).toContain('aim {"x":130,"y":112}');
      const mouse = send.mock.calls.filter(call => call[0] === 'Input.dispatchMouseEvent').map(call => call[1]);
      expect(mouse.length).toBeGreaterThan(0);
      for (const event of mouse) expect(event).toMatchObject({ x: 130, y: 112 });
    });

    it('says nothing when the gesture is refused, so the cursor never presses a covered element', async () => {
      const fixture = aiming({ x: 10, y: 20, width: 30, height: 40 }, { message: 'The element is covered by a dialog', covered: true });
      await withTarget(fixture);
      await expect(fixture.page.clickNode(node())).rejects.toThrow('covered by a dialog');
      expect(fixture.sent).toEqual([]);
    });

    it('says nothing about an element with no box, and the click still happens', async () => {
      const fixture = aiming(null);
      await withTarget(fixture);
      await expect(fixture.page.clickNode(node())).resolves.toBeTruthy();
      expect(fixture.sent).toEqual([]);
    });

    it('a page without the content script costs the gesture nothing', async () => {
      const fixture = aiming({ x: 1, y: 2, width: 3, height: 4 });
      await withTarget(fixture);
      fixture.adapter.sendTabMessage = vi.fn(async () => {
        throw new Error('Receiving end does not exist');
      });
      await expect(fixture.page.clickNode(node())).resolves.toBeTruthy();
    });

    it('re-aims for a hover as well, since the cursor is drawn for that too', async () => {
      const fixture = aiming({ x: 7, y: 8, width: 9, height: 10 });
      await withTarget(fixture);
      await fixture.page.hoverNode(node());
      expect(fixture.sent).toEqual([{ type: 'AGENT_POINTER', rect: { x: 7, y: 8, w: 9, h: 10 }, point: { x: 5, y: 5 } }]);
    });
  });

  it('waits for the tab the page asked to open and reports it', async () => {
    let created: ((tab: chrome.tabs.Tab) => void) | undefined;
    const adapter = {
      addTabCreatedListener: vi.fn(listener => (created = listener)),
      removeTabCreatedListener: vi.fn(),
    };
    const { page, handle } = clickable(() => {
      (page as unknown as { _windowOpened: boolean })._windowOpened = true;
      setTimeout(() => created?.({ id: 99, openerTabId: 7 } as chrome.tabs.Tab), 30);
    }, adapter);

    Object.assign(page, { _requireHandle: vi.fn().mockResolvedValue(handle) });
    const outcome = await page.clickNode(new DOMElementNode({ tagName: 'a', xpath: null, attributes: {}, children: [], isVisible: true }));

    expect(outcome).toEqual({ dialog: undefined, fileChooser: false, newTabId: 99 });
    expect(adapter.removeTabCreatedListener).toHaveBeenCalledWith(created);
  });

  it('puts the scroll back when the gesture is refused, so an open layer stays where the model saw it', async () => {
    const adapter = { addTabCreatedListener: vi.fn(), removeTabCreatedListener: vi.fn() };
    const { page, handle } = clickable(() => undefined, adapter);
    const target = (await handle.evaluateHandle()).asElement() as { evaluate: ReturnType<typeof vi.fn> };
    const scrolledTo: number[][] = [];
    target.evaluate = vi.fn(async (fn: unknown, ...args: unknown[]) => {
      if (String(fn).includes('scrollX')) return [0, 1406];
      if (String(fn).includes('scrollTo')) {
        scrolledTo.push(args as number[]);
        return undefined;
      }
      return { message: 'The element is covered by a dialog', buttons: ['I Consent'], covered: true };
    });
    Object.assign(page, { _requireHandle: vi.fn().mockResolvedValue(handle) });

    await expect(
      page.clickNode(new DOMElementNode({ tagName: 'button', xpath: null, attributes: {}, children: [], isVisible: true })),
    ).rejects.toThrow('covered by a dialog');
    expect(scrolledTo).toEqual([[0, 1406]]);
  });

  it('is refused while the target is still moving, and the scroll is put back', async () => {
    const adapter = { addTabCreatedListener: vi.fn(), removeTabCreatedListener: vi.fn() };
    const { page, handle } = clickable(() => undefined, adapter);
    const target = (await handle.evaluateHandle()).asElement() as { evaluate: ReturnType<typeof vi.fn> };
    const scrolledTo: number[][] = [];
    target.evaluate = vi.fn(async (fn: unknown, ...args: unknown[]) => {
      if (String(fn).includes('scrollX')) return [0, 40];
      if (String(fn).includes('scrollTo')) {
        scrolledTo.push(args as number[]);
        return undefined;
      }
      // coverBlocker passes; the box keeps moving from frame to frame.
      return String(fn).includes('requestAnimationFrame') ? true : null;
    });
    Object.assign(page, { _requireHandle: vi.fn().mockResolvedValue(handle) });

    await expect(
      page.clickNode(new DOMElementNode({ tagName: 'button', xpath: null, attributes: {}, children: [], isVisible: true })),
    ).rejects.toThrow('still moving');
    expect(scrolledTo).toEqual([[0, 40]]);
  });

  it('does not wait after a click that opened nothing', async () => {
    const adapter = { addTabCreatedListener: vi.fn(), removeTabCreatedListener: vi.fn() };
    const { page, handle } = clickable(() => undefined, adapter);
    Object.assign(page, { _requireHandle: vi.fn().mockResolvedValue(handle) });

    const startedAt = Date.now();
    const outcome = await page.clickNode(new DOMElementNode({ tagName: 'button', xpath: null, attributes: {}, children: [], isVisible: true }));

    expect(outcome.newTabId).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe('pointerTarget', () => {
  /** A node of the fake tree below: a box, whether it is a control of its own, and its children. */
  interface Spec {
    name: string;
    w?: number;
    h?: number;
    control?: boolean;
    kids?: Spec[];
  }

  interface Fake extends Element {
    _kids: Fake[];
    _control: boolean;
  }

  /**
   * Builds a tree of fake elements with the parts `pointerTarget` uses: boxes, parents, siblings, `contains` and a
   * `querySelectorAll` that answers `*` with every descendant and the control selector with the flagged ones.
   */
  const tree = (spec: Spec): Record<string, Fake> => {
    const byName: Record<string, Fake> = {};
    const make = (node: Spec, parent: Fake | null): Fake => {
      const kids: Fake[] = [];
      const el = {
        _kids: kids,
        _control: node.control ?? false,
        labels: null,
        parentElement: parent,
        nextElementSibling: null,
        previousElementSibling: null,
        getBoundingClientRect: () => ({ width: node.w ?? 0, height: node.h ?? 0 }),
        contains: (other: unknown) => other === el || kids.some(kid => kid.contains(other as Node)),
        querySelectorAll: (selector: string) => {
          const found: Fake[] = [];
          const walk = (from: Fake) => {
            for (const kid of from._kids) {
              if (selector === '*' || kid._control) found.push(kid);
              walk(kid);
            }
          };
          walk(el);
          return found;
        },
      } as unknown as Fake;
      for (const kid of node.kids ?? []) kids.push(make(kid, el));
      kids.forEach((kid, i) => {
        Object.assign(kid, { previousElementSibling: kids[i - 1] ?? null, nextElementSibling: kids[i + 1] ?? null });
      });
      byName[node.name] = el;
      return el;
    };
    make(spec, null);
    return byName;
  };

  beforeEach(() => vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800 }));
  afterEach(() => vi.unstubAllGlobals());

  it('aims at an element that has a box', () => {
    const { button } = tree({ name: 'button', w: 20, h: 20 });
    expect(pointerTarget(button)).toBe(button);
  });

  it('aims at the visible label of a hidden checkbox', () => {
    const { label, input } = tree({ name: 'page', w: 600, h: 400, kids: [{ name: 'input' }, { name: 'label', w: 80, h: 20 }] });
    Object.assign(input, { labels: [tree({ name: 'other' }).other, label] });
    expect(pointerTarget(input)).toBe(label);
  });

  it('aims at the first visible descendant of an inline wrapper', () => {
    const { link, image } = tree({ name: 'link', kids: [{ name: 'empty' }, { name: 'image', w: 50, h: 50 }] });
    expect(pointerTarget(link)).toBe(image);
  });

  it('aims at the rendered wrapper of a zero-box custom control', () => {
    // A combobox, tile or checkbox the page draws in a wrapper: the element itself has no box at all.
    const { control, wrapper } = tree({
      name: 'page',
      w: 900,
      h: 700,
      kids: [{ name: 'wrapper', w: 200, h: 40, kids: [{ name: 'control', control: true }] }],
    });
    expect(pointerTarget(control)).toBe(wrapper);
  });

  it('stops at a wrapper that holds another control and aims at a visible sibling instead', () => {
    const { control, text } = tree({
      name: 'list',
      w: 400,
      h: 300,
      kids: [{ name: 'control', control: true }, { name: 'text', w: 60, h: 20 }, { name: 'sibling-control', w: 40, h: 20, control: true }],
    });
    expect(pointerTarget(control)).toBe(text);
  });

  it('never aims at an ancestor that covers most of the screen', () => {
    const { control, page } = tree({ name: 'page', w: 1000, h: 800, kids: [{ name: 'wrapper', kids: [{ name: 'control', control: true }] }] });
    expect(pointerTarget(control)).not.toBe(page);
    expect(pointerTarget(control)).toBe(control);
  });

  it('refuses to aim elsewhere when nothing in the chain is clickable', () => {
    const { control } = tree({ name: 'page', kids: [{ name: 'wrapper', kids: [{ name: 'control', control: true }] }] });
    // Returned unchanged: the caller then reports that the element has no visible area.
    expect(pointerTarget(control)).toBe(control);
  });
});

describe('boxMoving', () => {
  const element = (boxes: number[][]) => {
    let read = 0;
    return {
      getBoundingClientRect: () => {
        const [left, top, width, height] = boxes[Math.min(read++, boxes.length - 1)];
        return { left, top, width, height };
      },
    } as unknown as Element;
  };

  beforeEach(() => vi.stubGlobal('document', { hidden: false }));
  afterEach(() => vi.unstubAllGlobals());

  it('waits for no frame in a tab nobody sees', async () => {
    vi.stubGlobal('document', { hidden: true });
    await expect(boxMoving(element([[0, 100, 200, 30], [0, 140, 200, 30]]))).resolves.toBe(false);
  });

  it('reports a box that moved between two frames', async () => {
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
    await expect(boxMoving(element([[0, 100, 200, 30], [0, 140, 200, 30]]))).resolves.toBe(true);
    await expect(boxMoving(element([[0, 100, 200, 30]]))).resolves.toBe(false);
  });

  it('counts a frame that never comes as still, so nothing is refused for want of an answer', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => undefined);
    const moving = boxMoving(element([[0, 100, 200, 30]]));
    await vi.advanceTimersByTimeAsync(300);
    await expect(moving).resolves.toBe(false);
    vi.useRealTimers();
  });
});

describe('typingMethod', () => {
  it('types with key presses unless the text is very long or has a line break', () => {
    expect(typingMethod('05/20/2024', 'text')).toBe('keys');
    expect(typingMethod('S3cret!', 'password')).toBe('keys');
    // A typed line break is Enter, and many chat boxes are textareas that send on it.
    expect(typingMethod('line one\nline two', 'textarea')).toBe('insert');
    expect(typingMethod('line one\nline two', 'contenteditable')).toBe('keys');
    expect(typingMethod('line one\nline two', 'text')).toBe('insert');
    expect(typingMethod('x'.repeat(301), 'textarea')).toBe('insert');
  });
});

describe('toNativeInputValue', () => {
  it.each([
    ['2024-05-20', 'date', '2024-05-20'],
    ['2024/5/2', 'date', '2024-05-02'],
    ['05/20/2024', 'date', '2024-05-20'],
    ['20/05/2024', 'date', '2024-05-20'],
    ['20.05.2024', 'date', '2024-05-20'],
    ['May 20, 2024', 'date', '2024-05-20'],
    ['Monday, May 20, 2024', 'date', '2024-05-20'],
    ['20 May 2024', 'date', '2024-05-20'],
    ['Sept 3rd 2024', 'date', '2024-09-03'],
    ['2024-05-20T10:00', 'date', '2024-05-20'],
    ['15:30', 'time', '15:30'],
    ['3:30 PM', 'time', '15:30'],
    ['12 am', 'time', '00:00'],
    ['09:05:30', 'time', '09:05:30'],
    ['2024-05-20T15:30', 'datetime-local', '2024-05-20T15:30'],
    ['2024-05-20 15:30', 'datetime-local', '2024-05-20T15:30'],
    ['May 20, 2024 at 3:30 pm', 'datetime-local', '2024-05-20T15:30'],
    ['05/20/2024, 9:00 AM', 'datetime-local', '2024-05-20T09:00'],
    ['2024-05', 'month', '2024-05'],
    ['05/2024', 'month', '2024-05'],
    ['May 2024', 'month', '2024-05'],
    ['#ff0000', 'color', '#ff0000'],
  ])('%s as %s', (text, type, value) => {
    expect(toNativeInputValue(text, type)).toBe(value);
  });

  it.each([
    ['next Friday', 'date'],
    ['13/13/2024', 'date'],
    ['25:00', 'time'],
    ['13 pm', 'time'],
    ['2024-05-20', 'datetime-local'],
    ['2024-13', 'month'],
  ])('refuses %s as %s', (text, type) => {
    expect(toNativeInputValue(text, type)).toBeNull();
  });
});

describe('Page inputTextNode on a native date field', () => {
  const dateField = (evaluate: ReturnType<typeof vi.fn>) => {
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    const dispatchMouse = vi.fn();
    Object.assign(page as unknown as Record<string, unknown>, {
      _requireHandle: vi.fn().mockResolvedValue({ evaluate }),
      _dispatchMouse: dispatchMouse,
    });
    return { page, dispatchMouse };
  };

  it('sets the value directly from a written date and reports the value the field holds', async () => {
    let value = '';
    const evaluate = vi.fn()
      .mockResolvedValueOnce({ mode: 'setter', type: 'date', secret: false })
      .mockImplementationOnce(async (_fn: unknown, next: string) => {
        value = next;
      })
      .mockImplementation(async () => value);
    const { page, dispatchMouse } = dateField(evaluate);

    await expect(page.inputTextNode(new DOMElementNode({ tagName: 'input', xpath: null, attributes: {}, children: [], isVisible: true }), 'May 20, 2024'))
      .resolves.toEqual({ matched: true, secret: false, actualLength: 10, actual: '2024-05-20' });
    expect(dispatchMouse).not.toHaveBeenCalled();
  });

  it('refuses text that is not a date with the format to use', async () => {
    const evaluate = vi.fn().mockResolvedValueOnce({ mode: 'setter', type: 'date', secret: false });
    const { page } = dateField(evaluate);
    await expect(page.inputTextNode(new DOMElementNode({ tagName: 'input', xpath: null, attributes: {}, children: [], isVisible: true }), 'soon'))
      .rejects.toThrow(/2024-05-20/);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});

describe('coverBlocker', () => {
  let all: Fake[] = [];
  /** A minimal element: tag, attributes, children, rendered text and CSS position; selectors are tag and [attr="v"] lists. */
  class Fake {
    parentElement: Fake | null = null;
    children: Fake[];
    ownerDocument = { getElementById: (id: string) => all.find(node => node.id === id) ?? null };
    constructor(
      public tagName: string,
      public attrs: Record<string, string> = {},
      kids: Fake[] = [],
      private ownText = '',
      public position = 'static',
    ) {
      for (const kid of kids) kid.parentElement = this;
      this.children = kids;
      all.push(this);
    }
    get id() {
      return this.attrs.id ?? '';
    }
    get innerText(): string {
      return [this.ownText, ...this.children.map(kid => kid.innerText)].filter(Boolean).join(' ');
    }
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 10, height: 10 };
    }
    contains(other: Fake): boolean {
      return other === this || this.children.some(kid => kid.contains(other));
    }
    closest(selector: string): Fake | null {
      if (selector === 'label') return null;
      return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
    }
    descendants(): Fake[] {
      return this.children.flatMap(kid => [kid, ...kid.descendants()]);
    }
    matches(selector: string) {
      return selector.split(',').some(part => {
        const m = /^([a-z0-9]*)((?:\[[^\]]+\])*)$/.exec(part.trim());
        if (!m || (m[1] && m[1] !== this.tagName.toLowerCase())) return false;
        return [...m[2].matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, name, value]) =>
          value === undefined ? name in this.attrs : this.attrs[name] === value,
        );
      });
    }
    querySelectorAll(selector: string) {
      return this.descendants().filter(node => node.matches(selector));
    }
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  const mount = (target: Fake, hit: Fake | ((x: number, y: number) => Fake), body: Fake, activeElement: Fake | null = null) => {
    Object.assign(target, {
      getRootNode: () => ({ elementFromPoint: typeof hit === 'function' ? hit : () => hit, activeElement, querySelectorAll: (s: string) => body.querySelectorAll(s) }),
    });
    return coverBlocker(target as unknown as Element, false, true);
  };

  beforeEach(() => {
    all = [];
    vi.stubGlobal('getComputedStyle', (node: Fake) => ({ position: node.position }));
    vi.stubGlobal('innerWidth', 1000);
    vi.stubGlobal('innerHeight', 800);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('names a fixed banner by its heading and lists its buttons', () => {
    const accept = new Fake('BUTTON', {}, [], 'Accept all');
    const close = new Fake('BUTTON', { 'aria-label': 'Close' }, [], '×');
    const text = new Fake('P', {}, [], 'We use cookies to improve your experience on this website and more');
    const banner = new Fake('DIV', {}, [new Fake('H2', {}, [], 'Your privacy choices'), text, accept, close], '', 'fixed');
    const target = new Fake('BUTTON', {}, [], 'Search');
    const body = new Fake('BODY', {}, [banner, target]);

    expect(mount(target, text, body)).toEqual({
      covered: true,
      message: 'The element is covered by <div> "Your privacy choices"',
      buttons: ['Accept all', 'Close'],
      bar: true,
    });
  });

  it('names a dialog by aria-labelledby and says it is a dialog', () => {
    const title = new Fake('SPAN', { id: 't' }, [], 'Sign in to continue');
    const dialog = new Fake('DIV', { role: 'dialog', 'aria-labelledby': 't' }, [title, new Fake('BUTTON', {}, [], 'Not now')]);
    const target = new Fake('A', {}, [], 'Orders');
    const body = new Fake('BODY', {}, [dialog, target]);

    expect(mount(target, title, body)?.message).toBe('The element is covered by <div> dialog "Sign in to continue"');
  });

  it('names the open dialog when the hit is its empty backdrop', () => {
    const backdrop = new Fake('DIV', { class: 'backdrop' }, [], '', 'fixed');
    const dialog = new Fake('DIV', { 'aria-modal': 'true', 'aria-label': 'Choose your location' }, [new Fake('BUTTON', {}, [], 'Done')]);
    const target = new Fake('BUTTON', {}, [], 'Add to cart');
    const body = new Fake('BODY', {}, [backdrop, dialog, target]);

    expect(mount(target, backdrop, body)).toEqual({
      covered: true,
      message: 'The element is covered by <div> behind the dialog "Choose your location"',
      buttons: ['Done'],
    });
  });

  it('clips a long covering text to about 60 characters', () => {
    const layer = new Fake('DIV', {}, [], 'x'.repeat(200), 'sticky');
    const target = new Fake('BUTTON');
    const message = mount(target, layer, new Fake('BODY', {}, [layer, target]))!.message;
    expect(message).toBe(`The element is covered by <div> "${'x'.repeat(59)}…"`);
  });

  it("says when the target's own open list covers it", () => {
    const option = new Fake('LI', { role: 'option' }, [], 'Paris');
    const list = new Fake('UL', { id: 'suggestions', role: 'listbox' }, [option]);
    const target = new Fake('INPUT', { role: 'combobox', 'aria-controls': 'suggestions', 'aria-expanded': 'true' });
    const blocker = mount(target, option, new Fake('BODY', {}, [target, list]))!;
    expect(blocker.message).toMatch(/^The element is covered by <li> its own open list of suggestions: choose an option/);
    expect(blocker.buttons).toBeUndefined();
  });

  it("says when the focused field's open list covers the target", () => {
    const option = new Fake('LI', { role: 'option' }, [], 'Paris');
    const list = new Fake('UL', { role: 'listbox' }, [option]);
    const field = new Fake('INPUT', { 'aria-label': 'Destination', 'aria-expanded': 'true' });
    const target = new Fake('BUTTON', {}, [], 'Search');
    expect(mount(target, option, new Fake('BODY', {}, [field, list, target]), field)?.message).toBe(
      'The element is covered by <li> the open list of suggestions of the focused field "Destination": choose an option from it, or press Escape to close it first',
    );
  });

  it('aims at an uncovered inner point when only the centre is covered', () => {
    const badge = new Fake('SPAN', {}, [], 'New');
    const target = new Fake('BUTTON', {}, [], 'Open');
    expect(mount(target, (x, y) => (x === 5 && y === 5 ? badge : target), new Fake('BODY', {}, [badge, target]))).toEqual({
      offset: { x: 2.5, y: 2.5 },
    });
  });

  it('never names the dialog that holds the target', () => {
    const heading = new Fake('DIV', {}, [], 'Filter by size');
    const target = new Fake('SPAN', { role: 'checkbox' }, [], '38');
    const dialog = new Fake('DIV', { role: 'dialog', 'aria-label': 'Filters' }, [heading, target], '', 'fixed');
    const blocker = mount(target, heading, new Fake('BODY', {}, [dialog]))!;
    expect(blocker.message).toBe('The element is covered by <div> "Filter by size"');
    expect(blocker.clickThrough).toBeUndefined();
  });

  it('does not take the dialog that holds the target for the one behind an empty cover', () => {
    const cover = new Fake('DIV');
    const target = new Fake('SPAN', { role: 'checkbox' }, [], '38');
    const dialog = new Fake('DIV', { role: 'dialog', 'aria-label': 'Filters' }, [cover, target], '', 'fixed');
    expect(mount(target, cover, new Fake('BODY', {}, [dialog]))).toMatchObject({ covered: true, clickThrough: true });
  });

  it('clicks through an empty box that is no dialog or bar, but not an empty fixed one', () => {
    const empty = new Fake('DIV');
    const target = new Fake('BUTTON', {}, [], 'Next');
    expect(mount(target, empty, new Fake('BODY', {}, [empty, target]))).toMatchObject({ covered: true, clickThrough: true });
    const bar = new Fake('DIV', {}, [], '', 'sticky');
    expect(mount(target, bar, new Fake('BODY', {}, [bar, target]))?.clickThrough).toBeUndefined();
  });

  it('tells an empty layer over the whole window apart as a loading screen', () => {
    const layer = new Fake('DIV', {}, [], '', 'fixed');
    layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800 });
    const target = new Fake('BUTTON', {}, [], 'Search');
    expect(mount(target, layer, new Fake('BODY', {}, [layer, target]))).toMatchObject({ covered: true, loading: true });
  });

  it('closes a pop-up only by a control that says so, and never one holding a choice already made', () => {
    const closer = (layer: Fake) => popupCloser(layer as unknown as Element);
    const x = new Fake('BUTTON', { 'aria-label': 'Close dialog' }, [], '×');
    const offer = new Fake('BUTTON', {}, [], 'Claim my 35% off');
    expect(closer(new Fake('DIV', {}, [offer, x], '', 'fixed'))).toBe(x);
    expect(closer(new Fake('DIV', {}, [offer], '', 'fixed'))).toBeNull();
    // A link that leads elsewhere, an ordinary box, and a dialog with a ticked option are left to the model.
    expect(closer(new Fake('DIV', {}, [new Fake('A', { href: '/signup' }, [], 'Close')], '', 'fixed'))).toBeNull();
    expect(closer(new Fake('DIV', {}, [new Fake('BUTTON', {}, [], 'Close')]))).toBeNull();
    const ticked = new Fake('DIV', { role: 'checkbox', 'aria-checked': 'true' }, [], 'Pool');
    expect(closer(new Fake('DIV', { role: 'dialog' }, [ticked, new Fake('BUTTON', {}, [], 'Close')]))).toBeNull();
  });

  it('waits for a suggestion that holds what was typed, and only on fields that offer some', async () => {
    let labels = ['Yogyakarta'];
    const root = { querySelectorAll: () => labels.map(label => ({ getAttribute: () => label, textContent: '', getClientRects: () => [1] })) };
    const field = (attrs: Record<string, string>, value: string) => ({ value, getAttribute: (name: string) => attrs[name] ?? null, getRootNode: () => root }) as unknown as Element;
    expect(await suggestionsSettled(field({}, '85747'), 200)).toBe(false);
    setTimeout(() => (labels = ['85747 AZ']), 80);
    expect(await suggestionsSettled(field({ role: 'combobox' }, '85747'), 1000)).toBe(true);
    // Left over from the first letters: they are not an answer to the whole text.
    expect(await suggestionsSettled(field({ 'aria-autocomplete': 'list' }, 'Yellowstone'), 150)).toBe(false);
  });

  it('does not refuse a target that is on top', () => {
    const target = new Fake('BUTTON');
    expect(mount(target, target, new Fake('BODY', {}, [target]))).toBeNull();
  });
});

describe('typingDelayMs', () => {
  it('types quickly, and long text within the budget', () => {
    expect(typingDelayMs(0)).toBe(0);
    expect(typingDelayMs(8)).toBe(20);
    expect(typingDelayMs(100)).toBe(4);
    expect(typingDelayMs(300) * 300).toBeLessThanOrEqual(450);
  });
});

describe('Page inputTextNode on a page that replaces itself', () => {
  const field = () => new DOMElementNode({ tagName: 'input', xpath: null, attributes: {}, children: [], isVisible: true });
  const pageWhere = (typeInto: ReturnType<typeof vi.fn>) => {
    const page = new Page(1, 'https://example.com/', 'Example', {}, {} as IBrowserAdapter);
    const afterFreshRead = vi.fn().mockImplementation(async () => field());
    Object.assign(page as unknown as Record<string, unknown>, { _typeInto: typeInto, _afterFreshRead: afterFreshRead });
    return { page, afterFreshRead };
  };
  const done = { matched: true, secret: false, actualLength: 4, actual: 'shoe' };

  it.each([
    'Protocol error (DOM.resolveNode): {"code":-32000,"message":"Node with given id does not belong to the document"}',
    'Protocol error (DOM.resolveNode): {"code":-32000,"message":"No node with given id found"}',
    'Protocol error (Runtime.callFunctionOn): {"code":-32000,"message":"Cannot find context with specified id"}',
    'Node is detached from document',
  ])('finds the field again after "%s", twice if need be', async message => {
    const typeInto = vi.fn().mockRejectedValueOnce(new Error(message)).mockRejectedValueOnce(new Error(message)).mockResolvedValue(done);
    const { page } = pageWhere(typeInto);
    await expect(page.inputTextNode(field(), 'shoe')).resolves.toEqual(done);
    expect(typeInto).toHaveBeenCalledTimes(3);
  });

  it('gives up after three tries with what to do next, and never retries another failure', async () => {
    const lost = vi.fn().mockRejectedValue(new Error('Node is detached from document'));
    await expect(pageWhere(lost).page.inputTextNode(field(), 'shoe')).rejects.toThrow(/no longer available.*not filled.*wait_for/);
    expect(lost).toHaveBeenCalledTimes(3);
    const refused = vi.fn().mockRejectedValue(new Error('The field is disabled'));
    await expect(pageWhere(refused).page.inputTextNode(field(), 'shoe')).rejects.toThrow(/disabled/);
    expect(refused).toHaveBeenCalledTimes(1);
  });
});
