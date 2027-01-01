import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GENERAL_SETTINGS, TabState } from '@extension/storage';
import { ExecutionState } from '../../../agent/event/types';
import type { AgentEvent } from '../../../agent/event/types';
import type { TaskGroupManager } from '../../task-groups/manager';
import { TabRegistry } from '../../tab-registry/registry';
import { ActivityEngine } from '../engine';

vi.mock('@extension/storage', async importOriginal => ({
  ...(await importOriginal<object>()),
  tabOrchestrationStore: { setActive: async () => undefined, setTabs: async () => undefined, upsertTab: async () => undefined, removeTab: async () => undefined },
  appearanceSettingsStore: { getSettings: async () => ({ theme: 'violet' }) },
  generalSettingsStore: { getSettings: async () => ({ afterTaskTabs: 'keep' }) },
}));

vi.mock('@extension/i18n', async () => {
  const { default: words } = await import('../../../../../../packages/i18n/locales/en/messages.json');
  return { t: (key: keyof typeof words) => words[key].message };
});

let sent: string[];
const event = (state: ExecutionState) => ({ actor: 'system', state, data: { taskId: 't', details: '' } }) as unknown as AgentEvent;

function engineAt(activeTab: number | null) {
  const registry = new TabRegistry();
  const engine = new ActivityEngine(registry, { markGroupComplete: async () => undefined } as unknown as TaskGroupManager);
  engine.setCurrentTask('t', 'task', DEFAULT_GENERAL_SETTINGS);
  const work = (tabId: number) => {
    for (const tab of registry.getByState(TabState.PRIMARY_ACTIVE)) registry.update(tab.tabId, { state: TabState.BACKGROUND_ACTIVE });
    registry.register(tabId, 't', 'work');
    registry.update(tabId, { state: TabState.PRIMARY_ACTIVE });
  };
  if (activeTab !== null) work(activeTab);
  const see = async (state: ExecutionState, stopped?: boolean) => {
    sent = [];
    await engine.processEvent(event(state), stopped);
    return sent.sort();
  };
  return { see, work };
}

beforeEach(() => {
  vi.stubGlobal('chrome', {
    tabs: {
      query: async () => [{ id: 1 }, { id: 2 }, { id: 3 }],
      sendMessage: async (id: number, message: { active: boolean }) => void sent.push(`${id}:${message.active ? 'on' : 'off'}`),
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('the on-page status', () => {
  it('goes to the tab the agent works in, and leaves the one it moved from', async () => {
    const { see, work } = engineAt(1);
    // The first event also clears what an earlier service worker left lit.
    expect(await see(ExecutionState.STEP_START)).toEqual(['1:on', '2:off', '3:off']);
    expect(await see(ExecutionState.STEP_OK)).toEqual(['1:on']);
    work(2);
    expect(await see(ExecutionState.STEP_START)).toEqual(['1:off', '2:on']);
    expect(await see(ExecutionState.TASK_OK)).toEqual(['1:off', '2:off', '3:off']);
  });

  it('stays through a pause the user made, and goes when an interruption ended the task', async () => {
    const { see } = engineAt(1);
    await see(ExecutionState.STEP_START);
    expect(await see(ExecutionState.TASK_PAUSE)).toEqual(['1:on']);
    expect(await see(ExecutionState.TASK_PAUSE, true)).toEqual(['1:off', '2:off', '3:off']);
  });

  it('lights no tab when the one the agent works in is not known', async () => {
    const { see } = engineAt(null);
    expect(await see(ExecutionState.STEP_START)).toEqual(['1:off', '2:off', '3:off']);
  });

  it('leaves a question on the page when the step that asked it ends', async () => {
    const shown: string[] = [];
    chrome.tabs.sendMessage = (async (_id: number, message: { status?: string }) => void (message.status && shown.push(message.status))) as never;
    const registry = new TabRegistry();
    registry.register(1, 't', 'work');
    registry.update(1, { state: TabState.PRIMARY_ACTIVE });
    const engine = new ActivityEngine(registry, { markGroupComplete: async () => undefined } as unknown as TaskGroupManager);
    await engine.processEvent({ actor: 'navigator', state: ExecutionState.ACT_ASK_HUMAN, data: { taskId: 't', details: 'Which size?' } } as unknown as AgentEvent);
    await engine.processEvent({ actor: 'navigator', state: ExecutionState.STEP_OK, data: { taskId: 't', details: 'Navigation done' } } as unknown as AgentEvent);
    expect(shown).toEqual(['Which size?']);
  });

  it('never shows the id of the task', async () => {
    const shown: string[] = [];
    chrome.tabs.sendMessage = (async (_id: number, message: { status?: string }) => void (message.status && shown.push(message.status))) as never;
    const registry = new TabRegistry();
    registry.register(1, 't', 'work');
    registry.update(1, { state: TabState.PRIMARY_ACTIVE });
    const engine = new ActivityEngine(registry, { markGroupComplete: async () => undefined } as unknown as TaskGroupManager);
    await engine.processEvent({ actor: 'system', state: ExecutionState.TASK_START, data: { taskId: 'a0913ec4', details: 'a0913ec4' } } as unknown as AgentEvent);
    expect(shown).toEqual(['Getting started']);
  });

  it('keeps the words an action began with when it ends, never the result written for the model', async () => {
    const words: string[] = [];
    vi.stubGlobal('chrome', { tabs: { query: async () => [], sendMessage: async (_id: number, message: { status?: string }) => void words.push(message.status ?? '') } });
    const registry = new TabRegistry();
    registry.register(1, 't', 'work');
    registry.update(1, { state: TabState.PRIMARY_ACTIVE });
    const engine = new ActivityEngine(registry, {} as unknown as TaskGroupManager);
    engine.setCurrentTask('t', 'task', DEFAULT_GENERAL_SETTINGS);
    const say = (state: ExecutionState, details: string) => engine.processEvent({ actor: 'navigator', state, data: { taskId: 't', details } } as unknown as AgentEvent);
    await say(ExecutionState.ACT_START, 'Click “Add to basket”');
    await say(ExecutionState.ACT_OK, 'Clicked button with index 0: Add to basket');
    await say(ExecutionState.ACT_FAIL, 'Element with index 4 does not exist');
    expect(words).toEqual(['Click “Add to basket”', 'Click “Add to basket”', "That didn't work, trying another way"]);
  });
});
