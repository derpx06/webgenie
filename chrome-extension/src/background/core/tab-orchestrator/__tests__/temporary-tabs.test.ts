import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GENERAL_SETTINGS, TabState } from '@extension/storage';
import { TabOrchestrator } from '../index';

vi.mock('@extension/storage', async importOriginal => ({
  ...(await importOriginal<object>()),
  tabOrchestrationStore: {
    getState: async () => ({ tabs: {}, groups: {} }),
    setActive: async () => undefined,
    setTabs: async () => undefined,
    upsertTab: async () => undefined,
    removeTab: async () => undefined,
    upsertGroup: async () => undefined,
    removeGroup: async () => undefined,
  },
}));
vi.mock('../../event-bridge/bridge', () => ({ TabEventBridge: { getInstance: () => ({ subscribe: () => () => undefined }) } }));
vi.mock('../../task-groups/manager', () => ({
  titleFromTask: (text: string) => text,
  TaskGroupManager: class {
    createGroup = vi.fn(async () => ({ groupId: 'tg-t', chromeGroupId: 9 }));
    collapseInactiveGroups = async () => undefined;
    addTabToGroup = vi.fn(async () => undefined);
  },
}));

// Tab 1: where the task starts. Tab 2: the user's, open before the task. Tab 3: the user's, in a group of their own.
// Tab 4: opened by the agent during the task.
const before = [
  { id: 1, groupId: -1, url: 'https://start.example/' },
  { id: 2, groupId: -1, url: 'https://mine.example/' },
  { id: 3, groupId: 5, url: 'https://grouped.example/' },
];
const all = [...before, { id: 4, groupId: -1, url: 'https://new.example/' }];
let open = before;

describe('which tabs tidying up may close', () => {
  beforeEach(() => {
    open = before;
    vi.stubGlobal('chrome', {
      tabs: { query: async () => open, get: async (id: number) => all.find(tab => tab.id === id) },
      runtime: { sendMessage: async () => undefined },
    });
  });

  it('marks only the tabs opened during the task, never a tab the user already had', async () => {
    const orchestrator = TabOrchestrator.getInstance();
    await orchestrator.beginTask('t', 'Compare prices', { ...DEFAULT_GENERAL_SETTINGS, enableTabGrouping: true }, 1);
    open = all;
    for (const tabId of [2, 3, 4]) await orchestrator.updateActiveTab(tabId);

    expect(orchestrator.registry.getEphemeral('t').map(tab => tab.tabId)).toEqual([4]);
    const groups = (orchestrator as unknown as { _groupManager: { addTabToGroup: ReturnType<typeof vi.fn> } })._groupManager;
    // The user's grouped tab stays in their group; the ungrouped one and the agent's join the task's group.
    expect(groups.addTabToGroup.mock.calls.map(call => call[1])).toEqual([2, 4]);
  });

  it('keeps one current tab, so the tab the task ends on is the result tab', async () => {
    const orchestrator = TabOrchestrator.getInstance();
    expect(orchestrator.registry.getByState(TabState.PRIMARY_ACTIVE).map(tab => tab.tabId)).toEqual([4]);
  });

  it('leaves a start tab that sits in a group of the user\'s own in that group', async () => {
    const orchestrator = TabOrchestrator.getInstance();
    const groups = (orchestrator as unknown as { _groupManager: { createGroup: ReturnType<typeof vi.fn> } })._groupManager;
    groups.createGroup.mockClear();
    await orchestrator.beginTask('u', 'Read reviews', { ...DEFAULT_GENERAL_SETTINGS, enableTabGrouping: true }, 3);
    expect(groups.createGroup.mock.calls[0][2]).toEqual([]);
    // The tab a task starts from is the user's, even one an earlier task opened.
    await orchestrator.beginTask('v', 'Again', { ...DEFAULT_GENERAL_SETTINGS, enableTabGrouping: true }, 4);
    expect(orchestrator.registry.get(4)?.temporary).toBe(false);
  });

  it('puts a resumed task back in charge after another ran, without taking its tabs for the user\'s', async () => {
    const orchestrator = TabOrchestrator.getInstance();
    await orchestrator.beginTask('other', 'Something else', DEFAULT_GENERAL_SETTINGS, 2);
    await orchestrator.resumeTask('t', 'Compare prices', DEFAULT_GENERAL_SETTINGS);
    open = [...all, { id: 5, groupId: -1, url: 'https://later.example/' }];
    await orchestrator.updateActiveTab(5);
    expect(orchestrator.registry.getEphemeral('t').map(tab => tab.tabId)).toContain(5);
  });
});
