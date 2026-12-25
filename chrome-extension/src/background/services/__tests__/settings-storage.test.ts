import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Storage from '@extension/storage';
import { isUrlAllowed } from '../../browser/util';

/** chrome.storage.local with a turn of delay on every call, so two writers can interleave as they do in the browser. */
const stored: Record<string, unknown> = {};
const later = () => new Promise(resolve => setTimeout(resolve, 1));
const local = {
  get: async (keys: string[]) => {
    await later();
    return structuredClone(Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]])));
  },
  set: async (items: Record<string, unknown>) => {
    await later();
    Object.assign(stored, structuredClone(items));
  },
  onChanged: { addListener: () => {} },
};

let s: typeof Storage;
beforeAll(async () => {
  vi.stubGlobal('chrome', { storage: { local } });
  s = await import('@extension/storage');
});
beforeEach(() => {
  for (const key of Object.keys(stored)) delete stored[key];
});

const provider = (type: string, modelNames = [`${type}-model`]) => ({ type, apiKey: 'k', name: type, modelNames }) as Storage.ProviderConfig;
const answer = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body });

describe('settings writes', () => {
  it('keeps both of two changes made at the same time', async () => {
    await Promise.all([s.generalSettingsStore.updateSettings({ maxSteps: 25 }), s.generalSettingsStore.updateSettings({ useVision: false })]);
    expect(await s.generalSettingsStore.getSettings()).toMatchObject({ maxSteps: 25, useVision: false });
  });

  it('starts an update from what another page stored, not from its own copy', async () => {
    await s.analyticsSettingsStore.updateSettings({ enabled: true });
    stored['analytics-settings'] = { ...(stored['analytics-settings'] as object), enabled: false };
    await s.analyticsSettingsStore.incrementTokens(5, 1);
    expect(await s.analyticsSettingsStore.getSettings()).toMatchObject({ enabled: false, totalInputTokens: 5 });
  });

  it('goes on writing after an update that threw', async () => {
    await expect(s.generalSettingsStore.set(() => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await s.generalSettingsStore.updateSettings({ maxSteps: 7 });
    expect((await s.generalSettingsStore.getSettings()).maxSteps).toBe(7);
  });
});

describe('site rules', () => {
  it.each([
    ['https://www.Example.com/', 'example.com'],
    ['*.example.com', 'example.com'],
    ['localhost:3000', 'localhost'],
    ['https://example.com/a/B?q=1', 'example.com/a/b?q=1'],
    ['www.com', 'www.com'],
    ['not a site', null],
    ['chrome://settings', null],
    ['', null],
  ])('reads %s as %s', (typed, rule) => expect(s.parseSiteRule(typed)).toBe(rule));

  it('blocks the whole site when its address was pasted, also when an older version saved it', async () => {
    await s.firewallStore.addToDenyList('https://www.example.com/');
    let { denyList } = await s.firewallStore.getFirewall();
    expect(isUrlAllowed('https://shop.example.com/cart', [], denyList)).toBe(false);

    stored['firewall-settings'] = { denyList: ['example.org/'] };
    const old = await s.firewallStore.getFirewall();
    expect(old).toMatchObject({ enabled: true, allowList: [], denyList: ['example.org'] });
    expect(isUrlAllowed('https://example.org/page', [], old.denyList)).toBe(false);
    await s.firewallStore.removeFromDenyList('example.org');
    ({ denyList } = await s.firewallStore.getFirewall());
    expect(denyList).toEqual([]);
  });
});

describe('connected services', () => {
  it('moves the roles of a removed service to another one, or leaves them unset', async () => {
    await s.llmProviderStore.setProvider('openai', provider('openai'));
    await s.assignDefaultAgentModels('openai', provider('openai'));
    await s.llmProviderStore.setProvider('gemini', provider('gemini'));
    await s.disconnectProvider('openai');
    expect((await s.agentModelStore.getAgentModel(s.AgentNameEnum.Planner))?.provider).toBe('gemini');
    await s.disconnectProvider('gemini');
    expect(await s.agentModelStore.getConfiguredAgents()).toEqual([]);
  });

  it('keeps typed and removed model IDs through a refresh, and never brings back a removed service', async () => {
    await s.llmProviderStore.setProvider('openai', { ...provider('openai'), addedModels: ['mine'], hiddenModels: ['b'] });
    await s.llmProviderStore.setModelNames('openai', ['a', 'b']);
    expect((await s.llmProviderStore.getProvider('openai'))?.modelNames).toEqual(['mine', 'a']);
    await s.llmProviderStore.removeProvider('openai');
    await s.llmProviderStore.setModelNames('openai', ['a']);
    expect(await s.llmProviderStore.hasProvider('openai')).toBe(false);
  });
});

describe('checking a key', () => {
  const check = (type: Storage.ProviderTypeEnum, baseUrl?: string) => s.checkProvider(type, { apiKey: 'k', baseUrl });

  it('says why a service refused', async () => {
    const { OpenAI, Gemini, AzureOpenAI } = s.ProviderTypeEnum;
    for (const [type, status, expected] of [[OpenAI, 401, 'rejected'], [Gemini, 400, 'rejected'], [OpenAI, 429, 'busy'], [OpenAI, 404, 'notFound'], [OpenAI, 503, 'unreachable']] as const) {
      vi.stubGlobal('fetch', async () => answer(status));
      expect((await check(type)).status).toBe(expected);
    }
    vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('Failed to fetch')));
    expect((await check(OpenAI)).status).toBe('unreachable');
    expect((await check(AzureOpenAI)).status).toBe('unchecked');
  });

  it('finds a wrong OpenRouter key although its model list is public, and sends the key nowhere else', async () => {
    const fetch = vi.fn(async (url: string) => (url.endsWith('/key') ? answer(401) : answer(200, { data: [{ id: 'openai/gpt-5.1' }] })));
    vi.stubGlobal('fetch', fetch);
    expect((await check(s.ProviderTypeEnum.OpenRouter)).status).toBe('rejected');
    expect((await check(s.ProviderTypeEnum.OpenRouter, 'https://proxy.test/v1')).status).toBe('ok');
    expect(fetch.mock.calls.filter(([url]) => url.includes('proxy.test'))).toHaveLength(1);
  });

  it('finds an Ollama that lists models but refuses the extension, and keeps instruct models', async () => {
    vi.stubGlobal('fetch', async (url: string) => (url === 'http://localhost:11434/api/tags' ? answer(200, { models: [{ name: 'qwen2.5:7b-instruct' }] }) : answer(403)));
    expect((await check(s.ProviderTypeEnum.Ollama, 'http://localhost:11434/v1/')).status).toBe('denied');
    expect(s.chatModels(['Llama-3.3-70B-Instruct', 'gpt-3.5-turbo-instruct'])).toEqual(['Llama-3.3-70B-Instruct']);
  });
});
