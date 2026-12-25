import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IndexedDBStorageProvider } from '../IndexedDBStorageProvider';
import { ChromeBrowserAdapter } from '../ChromeBrowserAdapter';
import { ChromeStorageProvider } from '../ChromeStorageProvider';

describe('ChromeBrowserAdapter', () => {
  let adapter: ChromeBrowserAdapter;

  beforeEach(() => {
    adapter = new ChromeBrowserAdapter();
    const mockTabsQuery = vi.fn();
    const mockCaptureVisibleTab = vi.fn();
    const mockAddListener = vi.fn();
    const mockRemoveListener = vi.fn();
    const mockSendMessage = vi.fn();

    const mockTabsCreate = vi.fn();
    const mockTabsGet = vi.fn();
    const mockTabsUpdate = vi.fn();
    const mockTabsRemove = vi.fn();
    const mockTabsSendMessage = vi.fn();
    const mockTabsOnUpdatedAdd = vi.fn();
    const mockTabsOnUpdatedRemove = vi.fn();
    const mockTabsOnActivatedAdd = vi.fn();
    const mockTabsOnActivatedRemove = vi.fn();

    const mockDebuggerAttach = vi.fn();
    const mockDebuggerDetach = vi.fn();
    const mockDebuggerSendCommand = vi.fn();

    vi.stubGlobal('chrome', {
      tabs: {
        query: mockTabsQuery,
        captureVisibleTab: mockCaptureVisibleTab,
        create: mockTabsCreate,
        get: mockTabsGet,
        update: mockTabsUpdate,
        remove: mockTabsRemove,
        sendMessage: mockTabsSendMessage,
        onUpdated: {
          addListener: mockTabsOnUpdatedAdd,
          removeListener: mockTabsOnUpdatedRemove,
        },
        onActivated: {
          addListener: mockTabsOnActivatedAdd,
          removeListener: mockTabsOnActivatedRemove,
        },
      },
      runtime: {
        onMessage: {
          addListener: mockAddListener,
          removeListener: mockRemoveListener,
        },
        sendMessage: mockSendMessage,
      },
      debugger: {
        attach: mockDebuggerAttach,
        detach: mockDebuggerDetach,
        sendCommand: mockDebuggerSendCommand,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gets current URL', async () => {
    vi.mocked(chrome.tabs.query).mockResolvedValue([{ url: 'https://example.com' } as unknown as chrome.tabs.Tab]);
    const url = await adapter.getCurrentUrl();
    expect(chrome.tabs.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    expect(url).toBe('https://example.com');
  });

  it('captures screenshot', async () => {
    vi.mocked(chrome.tabs.captureVisibleTab as unknown as () => Promise<string>).mockResolvedValue('data:image/png;base64,abc');
    const screenshot = await adapter.captureScreenshot();
    expect(chrome.tabs.captureVisibleTab).toHaveBeenCalled();
    expect(screenshot).toBe('data:image/png;base64,abc');
  });

  it('injects scripts at once and gives up on a frame that never answers', async () => {
    vi.useFakeTimers();
    const executeScript = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('chrome', { scripting: { executeScript } });
    const injection = adapter.executeScript({ target: { tabId: 1, allFrames: true }, func: () => 1 });
    const failed = expect(injection).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ injectImmediately: true, target: { tabId: 1, allFrames: true } }));
    vi.useRealTimers();
  });

  it('handles capture visible tab error gracefully', async () => {
    vi.mocked(chrome.tabs.captureVisibleTab).mockRejectedValue(new Error('detaching'));
    const screenshot = await adapter.captureScreenshot();
    expect(screenshot).toBeUndefined();
  });

  it('adds and removes message listeners', () => {
    const listener = () => {};
    adapter.addMessageListener(listener);
    expect(chrome.runtime.onMessage.addListener).toHaveBeenCalledWith(listener);

    adapter.removeMessageListener(listener);
    expect(chrome.runtime.onMessage.removeListener).toHaveBeenCalledWith(listener);
  });

  it('sends message', async () => {
    vi.mocked(chrome.runtime.sendMessage as unknown as (...args: unknown[]) => Promise<unknown>).mockResolvedValue({ success: true });
    const response = await adapter.sendMessage({ type: 'PING' });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'PING' });
    expect(response).toEqual({ success: true });
  });

  it('queries tabs', async () => {
    const mockTabs = [{ id: 1, url: 'https://foo.com' }];
    vi.mocked(chrome.tabs.query).mockResolvedValue(mockTabs as unknown as chrome.tabs.Tab[]);
    const result = await adapter.queryTabs({ currentWindow: true });
    expect(chrome.tabs.query).toHaveBeenCalledWith({ currentWindow: true });
    expect(result).toEqual(mockTabs);
  });

  it('creates tab', async () => {
    const mockTab = { id: 2, url: 'https://bar.com' };
    vi.mocked(chrome.tabs.create as unknown as (...args: unknown[]) => Promise<chrome.tabs.Tab>).mockResolvedValue(mockTab as unknown as chrome.tabs.Tab);
    const result = await adapter.createTab({ url: 'https://bar.com' });
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'https://bar.com' });
    expect(result).toEqual(mockTab);
  });

  it('gets tab', async () => {
    const mockTab = { id: 3, url: 'https://baz.com' };
    vi.mocked(chrome.tabs.get).mockResolvedValue(mockTab as unknown as chrome.tabs.Tab);
    const result = await adapter.getTab(3);
    expect(chrome.tabs.get).toHaveBeenCalledWith(3);
    expect(result).toEqual(mockTab);
  });

  it('updates tab', async () => {
    const mockTab = { id: 4, url: 'https://qux.com' };
    vi.mocked(chrome.tabs.update as unknown as (...args: unknown[]) => Promise<chrome.tabs.Tab>).mockResolvedValue(mockTab as unknown as chrome.tabs.Tab);
    const result = await adapter.updateTab(4, { active: true });
    expect(chrome.tabs.update).toHaveBeenCalledWith(4, { active: true });
    expect(result).toEqual(mockTab);
  });

  it('removes tab', async () => {
    vi.mocked(chrome.tabs.remove).mockResolvedValue(undefined);
    await adapter.removeTab(5);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(5);
  });

  it('adds and removes tab updated listeners', () => {
    const listener = () => {};
    adapter.addTabUpdatedListener(listener);
    expect(chrome.tabs.onUpdated.addListener).toHaveBeenCalledWith(listener);

    adapter.removeTabUpdatedListener(listener);
    expect(chrome.tabs.onUpdated.removeListener).toHaveBeenCalledWith(listener);
  });

  it('adds and removes tab activated listeners', () => {
    const listener = () => {};
    adapter.addTabActivatedListener(listener);
    expect(chrome.tabs.onActivated.addListener).toHaveBeenCalledWith(listener);

    adapter.removeTabActivatedListener(listener);
    expect(chrome.tabs.onActivated.removeListener).toHaveBeenCalledWith(listener);
  });

  it('sends tab message', async () => {
    vi.mocked(chrome.tabs.sendMessage).mockResolvedValue({ status: 'ok' });
    const response = await adapter.sendTabMessage(6, { data: 'test' });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(6, { data: 'test' });
    expect(response).toEqual({ status: 'ok' });
  });

  it('attaches debugger', async () => {
    vi.mocked(chrome.debugger.attach).mockResolvedValue(undefined);
    await adapter.attachDebugger({ tabId: 7 }, '1.3');
    expect(chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 7 }, '1.3');
  });

  it('detaches debugger', async () => {
    vi.mocked(chrome.debugger.detach).mockResolvedValue(undefined);
    await adapter.detachDebugger({ tabId: 8 });
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 8 });
  });

  it('sends debugger command', async () => {
    vi.mocked(chrome.debugger.sendCommand as unknown as (...args: unknown[]) => Promise<unknown>).mockResolvedValue({ nodeId: 42 });
    const response = await adapter.sendDebuggerCommand({ tabId: 9 }, 'DOM.getDocument', { depth: 1 });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 9 }, 'DOM.getDocument', { depth: 1 });
    expect(response).toEqual({ nodeId: 42 });
  });
});

describe('ChromeStorageProvider', () => {
  let provider: ChromeStorageProvider;

  beforeEach(() => {
    provider = new ChromeStorageProvider();
    const mockGet = vi.fn();
    const mockSet = vi.fn();
    const mockRemove = vi.fn();

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: mockGet,
          set: mockSet,
          remove: mockRemove,
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gets value from storage', async () => {
    vi.mocked(chrome.storage.local.get as unknown as (...args: unknown[]) => Promise<unknown>).mockResolvedValue({ myKey: 'myValue' });
    const val = await provider.get('myKey');
    expect(chrome.storage.local.get).toHaveBeenCalledWith('myKey');
    expect(val).toBe('myValue');
  });

  it('returns null if value is not in storage', async () => {
    vi.mocked(chrome.storage.local.get as unknown as (...args: unknown[]) => Promise<unknown>).mockResolvedValue({});
    const val = await provider.get('nonExistentKey');
    expect(val).toBeNull();
  });

  it('sets value in storage', async () => {
    await provider.set('myKey', 'myValue');
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ myKey: 'myValue' });
  });

  it('removes value from storage', async () => {
    await provider.remove('myKey');
    expect(chrome.storage.local.remove).toHaveBeenCalledWith('myKey');
  });
});

describe('ChromeBrowserAdapter callback errors', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects bookmark callbacks when Chrome reports runtime.lastError', async () => {
    const runtime = { lastError: undefined as { message: string } | undefined };
    const search = vi.fn((_query: unknown, callback: (results: unknown[]) => void) => {
      runtime.lastError = { message: 'Bookmarks permission denied' };
      callback([]);
      runtime.lastError = undefined;
    });
    vi.stubGlobal('chrome', {
      runtime,
      bookmarks: { search },
    });

    await expect(new ChromeBrowserAdapter().searchBookmarks('webgenie')).rejects.toThrow('Bookmarks permission denied');
  });

  it('reports unsupported reading-list APIs instead of returning an empty success', async () => {
    vi.stubGlobal('chrome', { runtime: {}, });

    await expect(new ChromeBrowserAdapter().queryReadingList()).rejects.toThrow('chrome.readingList API not available');
  });
});

/**
 * Resuming a task rests on this write. It used to swallow its own failure, so a checkpoint that was never stored was
 * reported — and traced — as saved, and the task resumed from nothing.
 */
describe('IndexedDBStorageProvider', () => {
  const provider = () => {
    const store = new IndexedDBStorageProvider();
    const table = { get: vi.fn(), put: vi.fn(), delete: vi.fn() };
    (store as unknown as { db: { keyValues: typeof table } }).db = { keyValues: table };
    return { store, table };
  };

  it('reports a write it could not make', async () => {
    const { store, table } = provider();
    table.put.mockRejectedValue(new Error('QuotaExceededError'));
    await expect(store.set('checkpoint', { step: 3 })).rejects.toThrow('QuotaExceededError');
  });

  it('stays quiet when the write succeeds', async () => {
    const { store, table } = provider();
    table.put.mockResolvedValue('checkpoint');
    await expect(store.set('checkpoint', { step: 3 })).resolves.toBeUndefined();
    expect(table.put).toHaveBeenCalledWith({ key: 'checkpoint', value: { step: 3 } });
  });

  it('prunes only the checkpoints nobody came back to in a month', async () => {
    const { store, table } = provider();
    const day = 24 * 60 * 60 * 1000;
    const now = 100 * day;
    let stale: (row: { value: unknown }) => boolean = () => false;
    const deleted = vi.fn();
    Object.assign(table, { filter: (check: typeof stale) => ((stale = check), { delete: deleted }) });
    await store.prune(now);
    expect(deleted).toHaveBeenCalledOnce();
    expect(stale({ value: { updatedAt: now - 31 * day } })).toBe(true);
    expect(stale({ value: [{ at: now - 60 * day }, { at: now - 31 * day }] })).toBe(true);
    expect(stale({ value: { updatedAt: now - 29 * day } })).toBe(false);
    expect(stale({ value: [{ at: now - 60 * day }, { at: now - day }] })).toBe(false);
    expect(stale({ value: 'no date' })).toBe(false);
  });

  it('answers null for a value that is not there', async () => {
    const { store, table } = provider();
    table.get.mockResolvedValue(undefined);
    await expect(store.get('checkpoint')).resolves.toBeNull();
  });

  // A read that failed is not a value that is absent. Returning null for both made a blocked or corrupt store
  // indistinguishable from "no saved task", so the user was silently offered no resume. The checkpoint store
  // catches this and records that it could not tell.
  it('reports a read it could not make, rather than calling it empty', async () => {
    const { store, table } = provider();
    table.get.mockRejectedValue(new Error('InvalidStateError'));
    await expect(store.get('checkpoint')).rejects.toThrow('InvalidStateError');
  });
});
