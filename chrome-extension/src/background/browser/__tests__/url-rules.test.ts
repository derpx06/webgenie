import { describe, expect, it, vi } from 'vitest';
import { isBackgroundRequest } from '../page';
import { isUrlAllowed } from '../util';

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

describe('isUrlAllowed', () => {
  it.each(['https://evil.com./x', 'https://www.evil.com./', 'https://evil.com/'])('blocks %s', url =>
    expect(isUrlAllowed(url, [], ['evil.com'])).toBe(false));
  it('still allows other hosts', () => expect(isUrlAllowed('https://notevil.com./', [], ['evil.com'])).toBe(true));
});

describe('isBackgroundRequest', () => {
  it.each([
    'https://shop.test/api/shopping-cart',
    'https://d1abc.cloudfront.net/app.js',
    'https://x.test/api/mapping?q=1',
    'https://x.test/alivecheck-products',
  ])('waits for %s', url => expect(isBackgroundRequest(url)).toBe(false));
  it.each(['https://x.test/ping', 'https://x.test/api/heartbeat?t=1', 'https://x.test/google-analytics.js', 'wss://x.test/s'])(
    'does not wait for %s',
    url => expect(isBackgroundRequest(url)).toBe(true),
  );
});
