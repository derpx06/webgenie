import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Storage from '@extension/storage';

const state = vi.hoisted(() => ({ chosen: undefined as unknown, agents: {} as Record<string, unknown>, used: [] as string[] }));

vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));
vi.mock('@extension/storage', async importOriginal => ({
  ...(await importOriginal<typeof Storage>()),
  speechToTextModelStore: { getSpeechToTextModel: async () => state.chosen },
  agentModelStore: { getAgentModel: async (agent: string) => state.agents[agent] },
}));
vi.mock('../../agent/helper', () => ({ createChatModel: (_p: unknown, c: { modelName: string }) => (state.used.push(c.modelName), {}) }));
vi.mock('../../agent/agents/base', () => ({ invokeLLM: async () => ({ text: ' hello there ' }) }));

import { transcribeAudio } from '../speechToText';

const providers = {
  vx: { type: 'vertex_ai', apiKey: 'k', name: 'Vertex' },
  oa: { type: 'openai', apiKey: 'k', name: 'OpenAI' },
} as never;

describe('voice input picks a model that hears audio', () => {
  beforeEach(() => {
    state.chosen = undefined;
    state.agents = {};
    state.used = [];
  });

  it('uses the chosen voice model', async () => {
    state.chosen = { provider: 'vx', modelName: 'gemini-3.5-flash' };
    expect(await transcribeAudio(providers, 'AAAA')).toBe('hello there');
    expect(state.used).toEqual(['gemini-3.5-flash']);
  });

  it("falls back to the agent's model when none is chosen", async () => {
    state.agents = { navigator: { provider: 'vx', modelName: 'gemini-3.5-flash-lite' } };
    await transcribeAudio(providers, 'AAAA');
    expect(state.used).toEqual(['gemini-3.5-flash-lite']);
  });

  it('refuses with a clear reason when no model takes audio', async () => {
    state.agents = { navigator: { provider: 'oa', modelName: 'gpt-5-mini' } };
    await expect(transcribeAudio(providers, 'AAAA')).rejects.toThrow('chat_stt_model_notFound');
  });
});
