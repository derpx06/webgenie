/** Gaps in what the agent perceives and can operate: filters, collapsed panels, overlays, sliders, loading, readiness, masking. */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => ({
  connect: vi.fn(),
  ExtensionTransport: { connectTab: vi.fn() },
}));

import Page, { build_initial_state, coverBlocker, toNativeInputValue } from '../page';
import { DOMElementNode, DOMTextNode, filterControlIndexes } from '../dom/views';
import { windowAroundViewport } from '../../agent/prompts/base';
import type { IBrowserAdapter } from '../../adapters/IBrowserAdapter';

const el = (tagName: string, attributes: Record<string, string> = {}, extra: Partial<ConstructorParameters<typeof DOMElementNode>[0]> = {}) =>
  new DOMElementNode({ tagName, xpath: null, attributes, children: [], isVisible: true, ...extra });

const newPage = (adapter: Record<string, unknown> = {}) =>
  new Page(7, 'https://example.com/', 'Example', {}, {
    addTabCreatedListener: vi.fn(),
    removeTabCreatedListener: vi.fn(),
    sendTabMessage: vi.fn().mockResolvedValue(undefined),
    ...adapter,
  } as unknown as IBrowserAdapter);

describe('filter and sort controls of a long list', () => {
  it('are found, so the window around the viewport can keep them', () => {
    const map = new Map<number, DOMElementNode>();
    const sidebar = el('aside', { 'aria-label': 'Filters' });
    for (let i = 0; i < 400; i++) map.set(i, el('a', {}, { highlightIndex: i }));
    map.set(400, el('input', { role: 'checkbox', 'aria-label': 'In stock' }, { highlightIndex: 400 }));
    map.set(401, el('a', { 'aria-label': 'Under $25' }, { highlightIndex: 401, parent: sidebar }));
    map.set(402, el('button', { 'aria-label': 'Sort by: Featured' }, { highlightIndex: 402 }));
    const keep = filterControlIndexes(map);
    expect(keep.sort()).toEqual([400, 401, 402]);
    const text = [...map.keys()].map(i => `[${i}]${i ? '^' : ''}<a />`).join('\n');
    const shown = windowAroundViewport(text, 600, new Set(keep));
    for (const i of keep) expect(shown).toContain(`[${i}]`);
    expect(shown.length).toBeLessThan(800);
  });
});

describe('an element inside a closed panel', () => {
  type Box = { left: number; top: number; width: number; height: number };
  const fake = (tag: string, box: Box, style: Record<string, string> = {}, attrs: Record<string, string> = {}, text = '') => ({
    tagName: tag,
    parentElement: null as unknown,
    previousElementSibling: null as unknown,
    innerText: text,
    id: attrs.id ?? '',
    style: { position: 'static', overflowX: 'visible', overflowY: 'visible', visibility: 'visible', ...style },
    getAttribute: (name: string) => attrs[name] ?? null,
    getBoundingClientRect: () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height }),
    contains: () => false,
    matches: () => tag === 'BUTTON',
    querySelector: () => null,
    closest: () => null,
  });

  afterEach(() => vi.unstubAllGlobals());

  it('is reported as collapsed, with what opens it, not as covered by whatever is drawn there', () => {
    vi.stubGlobal('getComputedStyle', (node: { style: unknown }) => node.style);
    const opener = fake('BUTTON', { left: 0, top: 0, width: 100, height: 20 }, {}, { 'aria-controls': 'price', 'aria-expanded': 'false' }, 'Price');
    const panel = fake('DIV', { left: 0, top: 20, width: 100, height: 0 }, { overflowY: 'hidden' }, { id: 'price' });
    const target = fake('INPUT', { left: 0, top: 20, width: 20, height: 20 });
    const next = fake('H3', { left: 0, top: 20, width: 100, height: 30 }, {}, {}, 'Brand');
    target.parentElement = panel;
    Object.assign(target, {
      getRootNode: () => ({
        elementFromPoint: () => next,
        activeElement: null,
        querySelector: (s: string) => (s.includes('"price"') ? opener : null),
        querySelectorAll: () => [],
      }),
    });

    const blocker = coverBlocker(target as unknown as Element, false, true);
    expect(blocker?.message).toMatch(/collapsed/i);
    expect(blocker?.message).not.toMatch(/covered/);
    expect(blocker).toMatchObject({ collapsed: true, buttons: ['Price'] });
  });
});

/** A page whose click target answers the in-page functions from `answers`. */
function clicking(answers: { cover?: () => unknown; layer?: unknown; frame?: unknown; moving?: () => boolean }) {
  const page = newPage();
  const sent: string[] = [];
  const target = {
    frame: answers.frame,
    scrollIntoView: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async (fn: unknown) => {
      const source = String(fn);
      if (source.includes('scrollX')) return [0, 0];
      if (source.includes('requestAnimationFrame')) return answers.moving?.() ?? false;
      if (source.includes('_blank') || source.includes('scrollTo')) return false;
      return answers.cover?.() ?? null;
    }),
    evaluateHandle: vi.fn(async () => ({ asElement: () => answers.layer ?? null })),
    boundingBox: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 10, height: 10 }),
    clickablePoint: vi.fn().mockResolvedValue({ x: 5, y: 5 }),
  };
  const handle = { evaluateHandle: vi.fn().mockResolvedValue({ asElement: () => target }), evaluate: vi.fn() };
  Object.assign(page as unknown as Record<string, unknown>, {
    _puppeteerPage: { evaluate: vi.fn() },
    _pageClient: () => ({ send: vi.fn(async (_m: string, p: { type: string }) => void sent.push(p.type)) }),
    _requireHandle: vi.fn().mockResolvedValue(handle),
  });
  return { page, sent, target };
}

describe('a click on a target that is not ready yet', () => {
  it('waits out a brief cover and presses once', async () => {
    let looks = 0;
    const { page, sent } = clicking({ cover: () => (++looks < 4 ? { message: 'The element is covered by <div>', buttons: [], covered: true } : null) });
    await page.clickNode(el('button'));
    expect(sent.filter(type => type === 'mousePressed')).toHaveLength(1);
  });

  it('waits out a short slide and presses once', async () => {
    let checks = 0;
    const { page, sent } = clicking({ moving: () => ++checks < 9 });
    await page.clickNode(el('button'));
    expect(sent.filter(type => type === 'mousePressed')).toHaveLength(1);
  });

  it('is refused, with nothing sent, when the parent page covers the frame it sits in', async () => {
    const host = {
      boundingBox: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 300, height: 200 }),
      evaluate: vi.fn().mockResolvedValue({ message: 'The element is covered by <div> "Cookies"', buttons: [], covered: true }),
      evaluateHandle: vi.fn(async () => ({ asElement: () => null })),
    };
    const main = { parentFrame: () => null };
    const frame = { parentFrame: () => main, frameElement: vi.fn().mockResolvedValue(host) };
    const { page, sent } = clicking({ frame });
    await expect(page.clickNode(el('button'))).rejects.toThrow(/frame is covered by <div> "Cookies"/);
    expect(sent).toEqual([]);
    expect(host.evaluate.mock.calls[0].slice(1)).toEqual([false, true, { x: 5, y: 5 }]);
  });
});

describe('the covered hint', () => {
  it('names an unlabelled close control of the covering layer by its index', async () => {
    const client = {
      send: vi.fn().mockResolvedValue({ node: { backendNodeId: 1, children: [{ backendNodeId: 2, shadowRoots: [{ backendNodeId: 3 }] }, { backendNodeId: 4 }] } }),
    };
    const layer = { frame: { client, _id: 'main' }, backendNodeId: vi.fn().mockResolvedValue(1) };
    const { page, sent } = clicking({ layer, cover: () => ({ message: 'The element is covered by <div>', buttons: [], covered: true }) });
    const close = el('div', {}, { highlightIndex: 7, backendNodeId: 3, frameKey: 'main' });
    const more = el('a', { 'aria-label': 'Privacy policy' }, { highlightIndex: 8, backendNodeId: 4, frameKey: 'main' });
    const outside = el('button', {}, { highlightIndex: 9, backendNodeId: 40, frameKey: 'main' });
    Object.assign(page, { _cachedState: { ...build_initial_state(), selectorMap: new Map([[7, close], [8, more], [9, outside]]) } });
    await expect(page.clickNode(el('button'))).rejects.toThrow(/\[7\] <div> with no label, \[8\] "Privacy policy"/);
    expect(sent).toEqual([]);
  });
});

describe('a slider', () => {
  const slider = (initial: number, step: number, texts?: string[], focusable = true) => {
    let now = initial;
    const keys: string[] = [];
    const handle = {
      focus: vi.fn(),
      evaluate: vi.fn(async (fn: unknown) => {
        if (String(fn).includes('readOnly')) return { mode: 'slider', type: 'slider', secret: false };
        if (String(fn).includes('activeElement')) return focusable;
        return { now, text: texts?.[now] ?? '', min: 0, max: texts ? texts.length - 1 : 1000 };
      }),
    };
    const press = vi.fn(async (key: string) => {
      keys.push(key);
      const by = key.startsWith('Page') ? step * 10 : step;
      if (key === 'Home') now = 0;
      else if (key === 'End') now = texts ? texts.length - 1 : 1000;
      else now += /Right|PageUp/.test(key) ? by : -by;
      now = Math.min(texts ? texts.length - 1 : 1000, Math.max(0, now));
    });
    const page = newPage();
    Object.assign(page as unknown as Record<string, unknown>, { _requireHandle: vi.fn().mockResolvedValue(handle), _puppeteerPage: { keyboard: { press } } });
    return { page, keys };
  };

  it('is set to a number by keys, with few presses', async () => {
    const { page, keys } = slider(100, 1);
    await expect(page.inputTextNode(el('div'), '$737')).resolves.toMatchObject({ matched: true, actual: '737' });
    expect(keys.length).toBeLessThan(90);
  });

  it('stops at the closest step and says what it holds', async () => {
    const { page } = slider(0, 25);
    await expect(page.inputTextNode(el('div'), '60')).resolves.toMatchObject({ matched: false, actual: '50' });
  });

  it('is set by the text it shows', async () => {
    const { page } = slider(2, 1, ['Low', 'Medium', 'High', 'Max']);
    await expect(page.inputTextNode(el('div'), 'medium')).resolves.toMatchObject({ matched: true, actual: 'Medium' });
  });

  it('refuses a value outside its range', async () => {
    const { page } = slider(0, 1);
    await expect(page.inputTextNode(el('div'), '5000')).rejects.toThrow(/0 to 1000/);
  });

  it('is set by the amount it shows, not by its position', async () => {
    const { page } = slider(0, 1, Array.from({ length: 101 }, (_, i) => `$${i * 50}`));
    await expect(page.inputTextNode(el('div'), '$100')).resolves.toMatchObject({ matched: true, actual: '$100' });
  });

  it('that cannot take focus gets no keys, which would change another control', async () => {
    const { page, keys } = slider(0, 1, undefined, false);
    await expect(page.inputTextNode(el('div'), '5')).rejects.toThrow(/focus/);
    expect(keys).toEqual([]);
  });

  it('does not read "5k" as 5', () => {
    expect(toNativeInputValue('5k', 'range')).toBeNull();
    expect(toNativeInputValue('€1.500,00', 'range')).toBeNull();
  });

  it('as a range input takes a written amount and refuses a word', () => {
    expect(toNativeInputValue('$1,500', 'range')).toBe('1500');
    expect(toNativeInputValue('50%', 'range')).toBe('50');
    expect(toNativeInputValue('cheap', 'range')).toBeNull();
    expect(toNativeInputValue('between 5 and 10', 'range')).toBeNull();
  });
});

describe('a page read before it has finished loading', () => {
  const reading = (signs: () => unknown) => {
    const url = 'https://example.com/results';
    const page = newPage({ getTab: vi.fn().mockResolvedValue({ url, title: 'Results' }) });
    const state = () => {
      const read = build_initial_state(1, url, 'Results');
      read.elementTree.isTopElement = true; // as the root of a real read is
      read.elementTree.children.push(new DOMTextNode('Results', true, read.elementTree));
      for (let i = 0; i < 5; i++) read.selectorMap.set(i, el('a', {}, { highlightIndex: i }));
      return read;
    };
    const updateState = vi.fn(async () => state());
    const evaluate = vi.fn(async () => signs());
    Object.assign(page as unknown as Record<string, unknown>, {
      _validWebPage: true,
      _lastReadUrl: url,
      _updateState: updateState,
      _waitForDomStability: vi.fn().mockResolvedValue(undefined),
      _puppeteerPage: { evaluate },
    });
    return { page, updateState };
  };

  it('waits for the spinner to go and reads again', async () => {
    let looks = 0;
    const { page, updateState } = reading(() => ({ spinner: ++looks < 3, chars: 500 }));
    const state = await page.getState();
    expect(updateState).toHaveBeenCalledTimes(2);
    expect(state.elementTree.clickableElementsToString()).not.toMatch(/still loading/);
  });

  it('says so when the spinner outlasts the limit, and does not wait for it again', async () => {
    const { page, updateState } = reading(() => ({ spinner: true, chars: 500 }));
    const first = await page.getState();
    expect(first.elementTree.clickableElementsToString()).toMatch(/still loading/);
    // Reading a page that is still loading again only spends the time the read has left.
    expect(updateState).toHaveBeenCalledTimes(1);
    page.invalidateCache();
    const startedAt = Date.now();
    const second = await page.getState();
    expect(Date.now() - startedAt).toBeLessThan(300);
    expect(second.elementTree.clickableElementsToString()).toMatch(/still loading/);
  }, 15000);

  it('does not slow a loaded page', async () => {
    const { page, updateState } = reading(() => ({ spinner: false, chars: 500 }));
    const startedAt = Date.now();
    await page.getState();
    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(updateState).toHaveBeenCalledTimes(1);
  });
});

describe('a screenshot', () => {
  it('masks secret fields in every frame while it is taken and restores them', async () => {
    const order: string[] = [];
    const frame = (name: string, url = `https://example.com/${name}`) => ({
      url: () => url,
      // A lazy or still loading frame has no address and never answers: waiting for it cost 2 s a screenshot.
      evaluate: vi.fn(async (fn: unknown) => void order.push(`${String(fn).includes('unmask') ? 'restore' : 'mask'} ${name}`)),
    });
    const page = newPage();
    Object.assign(page as unknown as Record<string, unknown>, {
      ensurePuppeteerConnected: vi.fn(),
      _puppeteerPage: {
        frames: () => [frame('main'), frame('card'), frame('lazy', '')],
        evaluate: vi.fn(async () => ({ width: 800, height: 600, dpr: 1 })),
        screenshot: vi.fn(async () => {
          order.push('shot');
          return 'jpeg';
        }),
      },
    });
    await expect(page.takeScreenshot()).resolves.toBe('jpeg');
    expect(order).toEqual(['mask main', 'mask card', 'shot', 'restore main', 'restore card']);
  });
});
