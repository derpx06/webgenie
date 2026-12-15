import { describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => ({ connect: vi.fn(), ExtensionTransport: { connectTab: vi.fn() } }));
import { shownFrame } from '../page';

const frame = (box: { width: number; height: number } | null, missing = false) => ({
  frameElement: async () => (missing ? null : { boundingBox: async () => box, dispose: async () => undefined }),
});

describe('shownFrame', () => {
  it('counts a payment frame only when it is drawn at a usable size', async () => {
    expect(await shownFrame(frame({ width: 300, height: 40 }))).toBe(true);
    expect(await shownFrame(frame(null))).toBe(false);
    expect(await shownFrame(frame({ width: 0, height: 0 }))).toBe(false);
    expect(await shownFrame(frame(null, true))).toBe(true);
    expect(await shownFrame({ frameElement: async () => { throw new Error('detached'); } })).toBe(true);
  });
});
