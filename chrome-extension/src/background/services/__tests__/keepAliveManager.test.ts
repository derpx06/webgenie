import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepAliveManager } from '../keepAliveManager';

afterEach(() => vi.unstubAllGlobals());

describe('the keep-alive document', () => {
  it('is open for a task that starts while the one a dead worker left is being closed', async () => {
    let open = 1;
    const later = () => new Promise(resolve => setTimeout(resolve, 5));
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => path, getContexts: async () => Array.from({ length: open }) },
      offscreen: { Reason: {}, createDocument: () => later().then(() => void open++), closeDocument: () => later().then(() => void open--) },
    });
    void keepAliveManager.sweepOrphan();
    await keepAliveManager.startKeepAlive();
    await later();
    expect(open).toBe(1);
  });
});
