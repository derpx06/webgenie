import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatModels, fetchProviderModels, mergeModelLists, providerOfKey, ProviderTypeEnum, standInModel } from '@extension/storage';
import { isModelNotFoundError } from '../agent/agents/errors';
import { shouldUseFallback } from '../agent/agents/base';

afterEach(() => vi.unstubAllGlobals());

const reply = (body: unknown, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 401, json: async () => body }));

describe('the live model list', () => {
  it('reads Gemini chat models across pages, without the key in the address', async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => ({ ok: true, json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'p2' }) }))
      .mockImplementationOnce(async () => ({ ok: true, json: async () => ({ models: [{ name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] }] }) }));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchProviderModels(ProviderTypeEnum.Gemini, { apiKey: 'k' })).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash']);
    expect(String(fetch.mock.calls[0][0])).not.toContain('k');
    expect(String(fetch.mock.calls[1][0])).toContain('pageToken=p2');
  });

  it('reads Vertex publisher models with an OAuth token billed to the configured project, keeping chat models', async () => {
    const fetch = reply({
      publisherModels: [
        { name: 'publishers/google/models/gemini-3.8-flash' },
        { name: 'publishers/google/models/gemini-3.8-flash-tts' },
        { name: 'publishers/google/models/gemini-nano-banana-2.1' },
        { name: 'publishers/google/models/gemini-live-2.5-flash-native-audio' },
        { name: 'publishers/google/models/imagen-4' },
        { name: 'publishers/google/models/gemini-3.5-flash-lite' },
      ],
    });
    vi.stubGlobal('fetch', fetch);
    const config = { apiKey: 'ya29.t', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global' };
    expect(await fetchProviderModels(ProviderTypeEnum.VertexAI, config)).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
    const headers = (fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1].headers;
    expect(headers).toMatchObject({ Authorization: 'Bearer ya29.t', 'x-goog-user-project': 'p1' });
  });

  it('reads OpenAI-style lists, dropping models that are not for chat', async () => {
    vi.stubGlobal('fetch', reply({ data: [{ id: 'gpt-5.1' }, { id: 'text-embedding-3-large' }, { id: 'whisper-1' }, { id: 'gpt-5-mini' }] }));
    expect(await fetchProviderModels(ProviderTypeEnum.OpenAI, { apiKey: 'k' })).toEqual(['gpt-5.1', 'gpt-5-mini']);
  });

  it('gives null when it cannot read the list, so the saved list stays', async () => {
    vi.stubGlobal('fetch', reply({}, false));
    expect(await fetchProviderModels(ProviderTypeEnum.Anthropic, { apiKey: 'bad' })).toBeNull();
    expect(await fetchProviderModels(ProviderTypeEnum.Gemini, { apiKey: '' })).toBeNull();
    expect(await fetchProviderModels(ProviderTypeEnum.AzureOpenAI, { apiKey: 'k' })).toBeNull();
  });

  it('leads with the recommended models still offered and drops retired ones', () => {
    expect(mergeModelLists(['gemini-3.8-flash', 'gemini-2.5-flash'], ['gemma-3', 'gemini-3.8-flash', 'gemini-3.5-flash'])).toEqual([
      'gemini-3.8-flash',
      'gemma-3',
      'gemini-3.5-flash',
    ]);
    expect(chatModels(['a-2', 'a-10', 'a-2', 'a-10:batch'])).toEqual(['a-10', 'a-2']);
  });
});

describe('a retired model', () => {
  it('is recognised, and hands the task to the backup model', () => {
    const gone = new Error('Google request failed with status code 404: {"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users.","status":"NOT_FOUND"}}');
    expect(isModelNotFoundError(gone)).toBe(true);
    expect(shouldUseFallback(gone)).toBe(true);
    expect(isModelNotFoundError(new Error('Page not found 404'))).toBe(false);
  });
});

describe('the model that stands in for a busy one', () => {
  const main = (modelName: string) => ({ provider: 'p', modelName, reasoningEffort: 'low' as const });
  it('is the next one down that the service offers, with the same settings', () => {
    expect(standInModel(main('gemini-3.8-flash'), { modelNames: ['gemini-3.8-flash', 'gemini-3.5-flash'] })).toEqual(main('gemini-3.5-flash'));
    expect(standInModel(main('gemini-3.8-flash'), { modelNames: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] })?.modelName).toBe('gemini-3.5-flash-lite');
  });
  it('is never a model the service does not list, nor a guess for one we do not know', () => {
    expect(standInModel(main('gemini-3.8-flash'), { modelNames: ['gemini-3.8-flash'] })).toBeNull();
    expect(chatModels(['lyria-4', 'gemini-omni-1.2-flash', 'gemini-robotics-er-2-preview', 'deep-research-preview-04-2026', 'gemini-helium'])).toEqual(['gemini-helium']);
    expect(['sk-ant-1', 'sk-or-v1-1', 'sk-proj-1', ' gsk_1', 'sk-1'].map(providerOfKey)).toEqual(['anthropic', 'openrouter', 'openai', 'groq', null]);
    // A closed model moves to the one its service names, though the list saved with it is as old as it is.
    expect(standInModel({ provider: 'groq', modelName: 'llama-3.3-70b-versatile' }, { modelNames: ['llama-3.3-70b-versatile'] })?.modelName).toBe('openai/gpt-oss-120b');
    // An Azure name is the user's own deployment, never swapped for another.
    expect(standInModel({ provider: 'azure_openai', modelName: 'gpt-4o' }, {})).toBeNull();
    expect(standInModel(main('my-own-model'), { modelNames: ['my-own-model', 'gemini-3.5-flash'] })).toBeNull();
  });
});
