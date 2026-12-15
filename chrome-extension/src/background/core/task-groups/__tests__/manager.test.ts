import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IBrowserAdapter } from '../../../adapters/IBrowserAdapter';
// vi.mock is hoisted above this import, so the manager gets the fake store.
import { TaskGroupManager } from '../manager';

const groups: Record<string, any> = {};
vi.mock('@extension/storage', async importOriginal => ({
  ...(await importOriginal<object>()),
  tabOrchestrationStore: {
    getState: async () => ({ groups }),
    upsertGroup: async (group: any) => void (groups[group.groupId] = group),
    removeGroup: async (id: string) => void delete groups[id],
  },
}));



const tabs = [
  { id: 1, groupId: 7, url: 'https://a.example/x', title: 'A' },
  { id: 2, groupId: 7, url: 'https://b.example/y', title: 'B' },
  { id: 3, groupId: 7, url: 'chrome://newtab/', title: 'New tab' },
];

type Mocked = { [K in 'queryTabs' | 'getTab' | 'ungroupTabs' | 'createBookmark']: ReturnType<typeof vi.fn> };

function adapter() {
  return {
    queryTabs: vi.fn(async (q: { groupId?: number }) => tabs.filter(tab => tab.groupId === q.groupId)),
    getTab: vi.fn(async (id: number) => tabs.find(tab => tab.id === id) ?? Promise.reject(new Error('gone'))),
    ungroupTabs: vi.fn(async () => undefined),
    createBookmark: vi.fn(async (b: { title: string }) => ({ id: `bm-${b.title}` })),
  } as unknown as IBrowserAdapter & Mocked;
}

describe('TaskGroupManager after a task', () => {
  beforeEach(() => {
    for (const key of Object.keys(groups)) delete groups[key];
    vi.stubGlobal('chrome', { tabGroups: { update: () => undefined } });
    // Only tab 1 was recorded; the service worker restarted, so the manager's memory of the Chrome group is empty.
    groups['tg-t'] = { groupId: 'tg-t', taskId: 't', title: 'Compare prices', tabIds: [1], chromeGroupId: 7 };
  });

  it('ungroups every tab in the Chrome group from the stored id, recorded or not', async () => {
    const a = adapter();
    await new TaskGroupManager(a).dissolveGroup('tg-t');
    expect(a.ungroupTabs).toHaveBeenCalledWith(expect.arrayContaining([1, 2, 3]));
    expect(groups['tg-t']).toBeUndefined();
  });

  it('bookmarks the web pages in a folder named after the task', async () => {
    const a = adapter();
    expect(await new TaskGroupManager(a).bookmarkGroup('tg-t')).toBe(2);
    expect(a.createBookmark).toHaveBeenNthCalledWith(1, { title: 'Compare prices' });
    expect(a.createBookmark).toHaveBeenCalledWith({ parentId: 'bm-Compare prices', url: 'https://b.example/y', title: 'B' });
  });

  it('saves nothing when bookmarks are not allowed', async () => {
    const a = adapter();
    a.createBookmark.mockRejectedValue(new Error('no permission'));
    expect(await new TaskGroupManager(a).bookmarkGroup('tg-t')).toBe(0);
  });
});
