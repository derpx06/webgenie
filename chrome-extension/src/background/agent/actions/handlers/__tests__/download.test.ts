import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({ default: {} }));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { FilesHandler } from '../files';
import type { AgentContext } from '../../../types';

type Item = { id: number; state: string; filename: string; url: string; totalBytes: number };

/** A page whose link is clicked, and the browser's downloads as a function of the seconds since. */
function handler(downloads: (seconds: number) => Item[]) {
  const node = { getAllTextTillNextClickableElement: () => 'Annual report', attributes: {}, tagName: 'a' };
  let clickedAt = 0;
  const context = {
    emitEvent: () => undefined,
    browserContext: {
      browser: { searchDownloads: async () => (clickedAt ? downloads((Date.now() - clickedAt) / 1000) : []) },
      getCurrentPage: async () => ({
        getCurrentState: async () => ({ selectorMap: new Map([[1, node]]) }),
        clickNode: async () => void (clickedAt = Date.now()),
      }),
    },
  } as unknown as AgentContext;
  return new FilesHandler(context);
}

async function download(downloads: (seconds: number) => Item[], seconds?: number) {
  const start = Date.now();
  let took = 0;
  const running = handler(downloads)
    .handleDownload({ index: 1, seconds } as never)
    .then(result => ((took = (Date.now() - start) / 1000), result));
  await vi.advanceTimersByTimeAsync(130_000);
  return { result: await running, took };
}

const file = (state: string): Item => ({ id: 7, state, filename: '/tmp/report.pdf', url: 'https://x.test/report.pdf', totalBytes: 2048 });

describe('Waiting for a download', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('gives up early on a link that starts no download, unless the model asked for a longer wait', async () => {
    const early = await download(() => []);
    expect(early.result.error).toContain('No file was downloaded within 10 s');
    expect(early.took).toBeLessThan(11);
    expect((await download(() => [], 60)).took).toBeGreaterThanOrEqual(60);
  });

  it('waits the whole time for a file that did start', async () => {
    const { result } = await download(s => (s < 4 ? [] : [file(s < 25 ? 'in_progress' : 'complete')]));
    expect(result.error ?? '').toBe('');
    expect(result.extractedContent).toContain('report.pdf was saved');
  });
});
