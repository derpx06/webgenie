import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { HumanMessage } from '@langchain/core/messages';
import { getLlmCapabilities, ProviderTypeEnum } from '@extension/storage';
import { createRequire } from 'node:module';
import type { createChatModel as CreateChatModel } from '../helper';

// The browser build of the Groq and Cerebras SDKs calls fetch; under Node they pick node-fetch unless their web shim is
// loaded before the SDK, so the shims load first and the helper after them.
// The shims keep the fetch they find at load time, so every SDK gets one that forwards to whatever a test installs.
let wire: typeof fetch = globalThis.fetch;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => wire(...args)) as typeof fetch;
const fromGroq = createRequire(createRequire(import.meta.url).resolve('@langchain/groq'));
const fromCerebras = createRequire(createRequire(import.meta.url).resolve('@langchain/cerebras'));
let createChatModel: typeof CreateChatModel;
beforeAll(async () => {
  await import(fromGroq.resolve('groq-sdk/shims/web'));
  await import(fromCerebras.resolve('@cerebras/cerebras_cloud_sdk/shims/web'));
  ({ createChatModel } = await import('../helper'));
});

/**
 * The providers with their own wire format (not the OpenAI one covered in providers.test.ts, plus Bedrock's signed Converse API): each must call its own
 * host with the key, and turn the provider's tool-call reply into a parsed tool call. The wire is faked.
 */
const tool = {
  type: 'function' as const,
  function: { name: 'click_element', description: 'Click an element', parameters: { type: 'object', properties: { index: { type: 'number' } }, required: ['index'] } },
};

const openai = {
  id: 'x',
  object: 'chat.completion',
  created: 1,
  model: 'm',
  choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click_element', arguments: '{"index":3}' } }] } }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};
const anthropic = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude',
  content: [{ type: 'tool_use', id: 'tu_1', name: 'click_element', input: { index: 3 } }],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 2 },
};
const google = {
  candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'click_element', args: { index: 3 } } }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
};
const ollama = {
  model: 'llama3.1',
  created_at: '2026-01-01T00:00:00Z',
  message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'click_element', arguments: { index: 3 } } }] },
  done: true,
  done_reason: 'stop',
  prompt_eval_count: 5,
  eval_count: 2,
};

const bedrock = {
  output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'click_element', input: { index: 3 } } }] } },
  stopReason: 'tool_use',
  usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
  metrics: { latencyMs: 1 },
};

type Case = { type: ProviderTypeEnum; model: string; host: string; body: unknown; config?: Record<string, unknown>; auth: (h: Headers, url: string) => boolean };
const CASES: Case[] = [
  { type: ProviderTypeEnum.Anthropic, model: 'claude-sonnet-4-5', host: 'api.anthropic.com', body: anthropic, auth: h => h.get('x-api-key') === 'test-key' },
  { type: ProviderTypeEnum.Gemini, model: 'gemini-2.5-flash', host: 'generativelanguage.googleapis.com', body: google, auth: (h, u) => h.get('x-goog-api-key') === 'test-key' || u.includes('key=test-key') },
  {
    type: ProviderTypeEnum.VertexAI,
    model: 'gemini-2.5-flash',
    host: 'aiplatform.googleapis.com',
    body: google,
    config: { apiKey: 'ya29.token', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global' },
    auth: h => h.get('authorization') === 'Bearer ya29.token',
  },
  {
    type: ProviderTypeEnum.AzureOpenAI,
    model: 'gpt-5-mini',
    host: 'res.openai.azure.com',
    body: openai,
    config: { baseUrl: 'https://res.openai.azure.com', azureDeploymentNames: ['gpt-5-mini'], azureApiVersion: '2025-04-01-preview' },
    auth: h => h.get('api-key') === 'test-key',
  },
  { type: ProviderTypeEnum.Groq, model: 'llama-3.3-70b-versatile', host: 'api.groq.com', body: openai, auth: h => h.get('authorization') === 'Bearer test-key' },
  { type: ProviderTypeEnum.Cerebras, model: 'llama-3.3-70b', host: 'api.cerebras.ai', body: openai, auth: h => h.get('authorization') === 'Bearer test-key' },
  {
    type: ProviderTypeEnum.Bedrock,
    model: 'anthropic.claude-sonnet-4-5-v1:0',
    host: 'bedrock-runtime.eu-west-1.amazonaws.com',
    body: bedrock,
    config: { region: 'eu-west-1', bedrockSecretKey: 'secret' },
    auth: h => (h.get('authorization') ?? '').startsWith('AWS4-HMAC-SHA256 Credential=test-key/'),
  },
  { type: ProviderTypeEnum.Ollama, model: 'llama3.1', host: 'localhost', body: ollama, config: { apiKey: '', baseUrl: 'http://localhost:11434' }, auth: () => true },
];

describe('providers with their own wire format call their host and parse a tool call', () => {
  const originalWire = wire;
  afterEach(() => {
    wire = originalWire;
  });

  for (const c of CASES) {
    it(c.type, async () => {
      const seen: { url: string; headers: Headers }[] = [];
      wire = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        seen.push({ url, headers });
        return new Response(JSON.stringify(c.body), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;

      const model = createChatModel({ apiKey: 'test-key', type: c.type, name: c.type, ...c.config }, { provider: c.type, modelName: c.model }) as BaseChatModel;
      const reply = await (model as unknown as { bindTools: (t: unknown[]) => { invoke: (m: unknown[]) => Promise<{ tool_calls?: { name: string; args: { index: number } }[] }> } })
        .bindTools([tool])
        .invoke([new HumanMessage('click the button')]);

      expect(seen.length).toBeGreaterThan(0);
      const call = seen[seen.length - 1];
      expect(new URL(call.url).hostname).toContain(c.host);
      expect(c.auth(call.headers, call.url)).toBe(true);
      expect(reply.tool_calls?.[0]).toMatchObject({ name: 'click_element', args: { index: 3 } });
    });
  }
});

describe('Claude 5 and later get only the request fields they accept', () => {
  const originalWire = wire;
  afterEach(() => {
    wire = originalWire;
  });

  // Binds tools the way invokeTools does: a forced choice only where the model's capabilities allow one.
  const send = async (type: ProviderTypeEnum, model: string, body: unknown, config: Record<string, unknown> = {}, force = true) => {
    const sent: Record<string, unknown>[] = [];
    wire = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '{}');
      sent.push(JSON.parse(raw));
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const chat = createChatModel(
      { apiKey: 'test-key', type, name: type, ...config },
      { provider: type, modelName: model, parameters: { temperature: 0.3, topP: 0.9 }, reasoningEffort: 'high' },
    ) as unknown as { bindTools: (t: unknown[], k: unknown) => { invoke: (m: unknown[]) => Promise<{ tool_calls?: { name: string }[] }> } };
    const reply = await chat.bindTools([tool], force ? { tool_choice: 'any' } : {}).invoke([new HumanMessage('click the button')]);
    expect(reply.tool_calls?.[0]?.name).toBe('click_element');
    return sent[sent.length - 1];
  };

  it('Claude API (even when a forced tool call is asked for, it gets auto)', async () => {
    expect(getLlmCapabilities(ProviderTypeEnum.Anthropic, 'claude-sonnet-5-5').forceToolChoice).toBe(false);
    const body = await send(ProviderTypeEnum.Anthropic, 'claude-sonnet-5-5', anthropic);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(body).not.toHaveProperty('thinking');
    expect(body.tool_choice).toEqual({ type: 'auto' });
    expect(body.output_config).toEqual({ effort: 'high' });
    expect(body.max_tokens).toBeGreaterThanOrEqual(16_000);
  });

  it('older Claude keeps its sampling parameters and forced tool choice', async () => {
    const body = await send(ProviderTypeEnum.Anthropic, 'claude-sonnet-4-5', anthropic);
    expect(body.temperature).toBe(0.3);
    expect(body.tool_choice).toEqual({ type: 'any' });
    expect(body).not.toHaveProperty('output_config');
  });

  it('Bedrock', async () => {
    const model = 'global.anthropic.claude-sonnet-5-5';
    expect(getLlmCapabilities(ProviderTypeEnum.Bedrock, model).forceToolChoice).toBe(false);
    const body = await send(ProviderTypeEnum.Bedrock, model, bedrock, { region: 'us-east-1', bedrockSecretKey: 's' }, false);
    const inference = (body.inferenceConfig ?? {}) as Record<string, unknown>;
    expect(inference).not.toHaveProperty('temperature');
    expect(inference).not.toHaveProperty('topP');
    expect(body.additionalModelRequestFields).toEqual({ output_config: { effort: 'high' } });
    expect(body.toolConfig as Record<string, unknown>).not.toHaveProperty('toolChoice');
  });
});
