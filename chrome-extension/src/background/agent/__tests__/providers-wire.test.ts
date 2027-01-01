import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { markCachePrefix, readUsage } from '../agents/base';
import { getLlmCapabilities, llmProviderModelNames, ProviderTypeEnum } from '@extension/storage';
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
  // Loading every provider SDK (the AWS one inlined) takes past the 10 s hook default when the whole suite runs at once.
}, 60_000);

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

describe('an abandoned call stops its network request', () => {
  const originalWire = wire;
  afterEach(() => {
    wire = originalWire;
  });

  for (const c of CASES) {
    it(c.type, async () => {
      const signals: (AbortSignal | null | undefined)[] = [];
      wire = ((input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        // Cerebras warms its connection up with a GET first and waits for it.
        if ((init?.method ?? (input as Request).method)?.toUpperCase() !== 'POST') return Promise.resolve(new Response('{}'));
        signals.push(signal);
        return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
      }) as typeof fetch;
      const model = createChatModel({ apiKey: 'test-key', type: c.type, modelNames: [c.model], ...c.config } as never, { provider: c.type, modelName: c.model });
      // Two at once, as a call and its duplicate run: cancelling one leaves the other alone.
      const [first, second] = [new AbortController(), new AbortController()];
      const calls = [first, second].map(({ signal }) => model.invoke('hi', { signal }).catch(() => 'stopped'));
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      first.abort();
      expect(await calls[0]).toBe('stopped');
      expect(signals.map(signal => signal?.aborted)).toEqual([true, false]);
      second.abort();
      await calls[1];
      expect(signals[1]?.aborted).toBe(true);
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

describe('cache markers reach each provider where its prefix ends, never on the page message', () => {
  const originalWire = wire;
  afterEach(() => {
    wire = originalWire;
  });

  const conversation = () => [
    new SystemMessage('system prompt'),
    new HumanMessage('the task'),
    new AIMessage({ content: '', tool_calls: [{ id: 'c0', name: 'click_element', args: { index: 1 }, type: 'tool_call' }] }),
    new ToolMessage({ content: 'Clicked', tool_call_id: 'c0' }),
    new HumanMessage('the page, different on every call'),
  ];

  const send = async (type: ProviderTypeEnum, model: string, reply: unknown, config: Record<string, unknown> = {}) => {
    const sent: Record<string, unknown>[] = [];
    wire = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '{}');
      sent.push(JSON.parse(raw));
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const chat = createChatModel({ apiKey: 'test-key', type, name: type, ...config }, { provider: type, modelName: model }) as unknown as {
      bindTools: (t: unknown[]) => { invoke: (m: unknown[]) => Promise<AIMessage> };
    };
    const kind = getLlmCapabilities(type, model).promptCache;
    const message = await chat.bindTools([tool]).invoke(markCachePrefix(conversation(), kind));
    return { body: sent[sent.length - 1], message };
  };
  const json = (value: unknown) => JSON.stringify(value);

  it('Anthropic: cache_control on the system prompt and the task, none on the page and none at the top level', async () => {
    const reply = { ...anthropic, usage: { input_tokens: 300, output_tokens: 2, cache_read_input_tokens: 9000, cache_creation_input_tokens: 700 } };
    const { body, message } = await send(ProviderTypeEnum.Anthropic, 'claude-sonnet-4-5', reply);
    expect(body).not.toHaveProperty('cache_control');
    expect(json(body.system)).toContain('"cache_control":{"type":"ephemeral"}');
    const turns = body.messages as Array<{ content: unknown }>;
    expect(json(turns[0].content)).toContain('cache_control');
    expect(json(turns[turns.length - 1].content)).not.toContain('cache_control');
    // The newest tool result ends the history, which grows by a step each call: without a marker there it is never cached.
    expect(json(turns[turns.length - 2].content)).toContain('cache_control');
    // Input counts the cached part too, as on every other provider.
    expect(readUsage(message)).toMatchObject({ inputTokens: 10_000, cacheReadTokens: 9000 });
  });

  it('Bedrock (Claude): a cachePoint after the system prompt and the task, none on the page', async () => {
    const reply = { ...bedrock, usage: { inputTokens: 300, outputTokens: 2, totalTokens: 302, cacheReadInputTokens: 9000, cacheWriteInputTokens: 700 } };
    const { body, message } = await send(ProviderTypeEnum.Bedrock, 'global.anthropic.claude-sonnet-5-5', reply, { region: 'us-east-1', bedrockSecretKey: 's' });
    expect(json(body.system)).toContain('"cachePoint":{"type":"default"}');
    const turns = body.messages as Array<{ content: unknown }>;
    expect(json(turns[0].content)).toContain('cachePoint');
    expect(json(turns[turns.length - 1].content)).not.toContain('cachePoint');
    expect(readUsage(message)).toMatchObject({ inputTokens: 10_000, cacheReadTokens: 9000 });
  });

  it('OpenRouter (Claude): the newest tool result is marked too', async () => {
    const { body } = await send(ProviderTypeEnum.OpenRouter, 'anthropic/claude-sonnet-5.5', openai);
    const turns = body.messages as Array<{ role: string; content: unknown }>;
    expect(json(turns.find(turn => turn.role === 'tool')?.content)).toContain('cache_control');
  });

  it('providers that cache on the prefix alone get no marker', async () => {
    const { body } = await send(ProviderTypeEnum.Gemini, 'gemini-2.5-flash', google);
    expect(json(body)).not.toMatch(/cache_control|cachePoint/);
  });
});

describe('Gemini API accepts only user and model roles', () => {
  it('sends a tool result as role user, never function', async () => {
    let sent = '';
    const originalWire = wire;
    wire = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = String(init?.body ?? '');
      return new Response(JSON.stringify(google), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const model = createChatModel({ apiKey: 'test-key', type: ProviderTypeEnum.Gemini, name: 'g' }, { provider: ProviderTypeEnum.Gemini, modelName: 'gemini-3.5-flash-lite' }) as BaseChatModel;
      await (model as unknown as { bindTools: (t: unknown[]) => { invoke: (m: unknown[]) => Promise<unknown> } })
        .bindTools([tool])
        .invoke([
          new HumanMessage('click the button'),
          new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'click_element', args: { index: 3 } }] }),
          new ToolMessage({ content: 'clicked', tool_call_id: 'c1', name: 'click_element' }),
        ]);
    } finally {
      wire = originalWire;
    }
    expect(sent).toContain('functionResponse');
    expect(sent).not.toContain('"role":"function"');
  });
});

describe('how much Gemini thinks', () => {
  it.each([ProviderTypeEnum.Gemini, ProviderTypeEnum.VertexAI])('%s: a level for Gemini 3, a token budget for 2.5, never both', async type => {
    const sent: { generationConfig: { thinkingConfig: object } }[] = [];
    const originalWire = wire;
    wire = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(google), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const provider = type === ProviderTypeEnum.VertexAI ? { apiKey: 'ya29.token', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global' } : { apiKey: 'test-key' };
    try {
      for (const modelName of ['gemini-3.5-flash-lite', 'gemini-2.5-flash']) {
        await createChatModel({ type, name: 'g', ...provider }, { provider: type, modelName, reasoningEffort: 'medium' }).invoke([new HumanMessage('hi')]);
      }
    } finally {
      wire = originalWire;
    }
    expect(sent.map(body => body.generationConfig.thinkingConfig)).toEqual([{ thinkingLevel: 'MEDIUM' }, { thinkingBudget: 4096, includeThoughts: true }]);
  });
});

describe('cached tokens are read the same way for every provider', () => {
  const reply = (usage: Record<string, unknown>, raw: Record<string, unknown> = {}) =>
    new AIMessage({ content: '', usage_metadata: usage as never, response_metadata: { usage: raw } });

  it('takes DeepSeek, Groq and xAI cache hits from the raw usage when LangChain did not map them', () => {
    expect(readUsage(reply({ input_tokens: 1000, output_tokens: 5 }, { prompt_cache_hit_tokens: 800 }))?.cacheReadTokens).toBe(800);
    expect(readUsage(reply({ input_tokens: 1000, output_tokens: 5 }, { prompt_tokens_details: { cached_tokens: 640 } }))?.cacheReadTokens).toBe(640);
    // OpenAI and Gemini already include the cached part in input and map it: left as they are.
    expect(readUsage(reply({ input_tokens: 1000, output_tokens: 5, input_token_details: { cache_read: 600 } }))).toMatchObject({ inputTokens: 1000, cacheReadTokens: 600 });
  });
});

/**
 * Every model the settings offer, sent the way a task sends it: a forced tool only where allowed, an earlier tool call
 * and its result in the history. What each service refuses with a 400 (checked against their documents, December 2026)
 * must not be in the request.
 */
describe('every recommended model gets a request its service accepts', () => {
  const originalWire = wire;
  afterEach(() => {
    wire = originalWire;
  });
  const responses = {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    model: 'm',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'click_element', arguments: '{"index":3}', status: 'completed' },
    ],
    usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 4000 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 5020 },
  };
  const P = ProviderTypeEnum;
  const reply: Partial<Record<ProviderTypeEnum, unknown>> = { [P.Anthropic]: anthropic, [P.Gemini]: google, [P.VertexAI]: google, [P.Ollama]: ollama, [P.Bedrock]: bedrock };
  const config: Partial<Record<ProviderTypeEnum, Record<string, unknown>>> = {
    [P.VertexAI]: { apiKey: 'ya29.token', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global' },
    [P.AzureOpenAI]: { baseUrl: 'https://res.openai.azure.com', azureDeploymentNames: ['gpt-6.2-sol'], azureApiVersion: '2025-04-01-preview' },
    [P.OpenRouter]: { baseUrl: 'https://openrouter.ai/api/v1' },
    [P.Llama]: { baseUrl: 'https://api.meta.ai/v1' },
    [P.Bedrock]: { region: 'us-east-1', bedrockSecretKey: 's' },
    [P.Ollama]: { baseUrl: 'http://localhost:11434' },
  };

  const send = async (type: ProviderTypeEnum, modelName: string, reasoningEffort: 'minimal' | 'high' = 'minimal') => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const viaResponses = (type === P.OpenAI || type === P.AzureOpenAI) && modelName.startsWith('gpt-6');
    wire = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '{}');
      sent.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(raw || '{}') });
      return new Response(JSON.stringify(viaResponses ? responses : (reply[type] ?? openai)), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const caps = getLlmCapabilities(type, modelName);
    const chat = createChatModel({ apiKey: 'test-key', type, name: type, ...config[type] }, { provider: type, modelName, reasoningEffort }) as unknown as {
      bindTools: (t: unknown[], k: unknown) => { invoke: (m: unknown[]) => Promise<AIMessage> };
    };
    const bound = chat.bindTools([tool], caps.forceToolChoice ? { tool_choice: 'any' } : {});
    const history = [
      new SystemMessage('system prompt'),
      new HumanMessage('the task'),
      new AIMessage({ content: '', tool_calls: [{ id: 'c0', name: 'click_element', args: { index: 1 }, type: 'tool_call' }] }),
      new ToolMessage({ content: 'Clicked', tool_call_id: 'c0' }),
      new HumanMessage('the page'),
    ];
    const message = await bound.invoke(history);
    expect(message.tool_calls?.[0]).toMatchObject({ name: 'click_element', args: { index: 3 } });
    const first = sent[sent.length - 1];
    // A reply sent back with its validation error, as invokeTools does.
    await bound.invoke([...history, message, new ToolMessage({ content: 'Error: bad index', tool_call_id: message.tool_calls![0].id! })]);
    return { ...first, again: sent[sent.length - 1].body, message, caps };
  };

  for (const [type, names] of Object.entries(llmProviderModelNames) as [ProviderTypeEnum, string[]][]) {
    it(type, async () => {
      for (const name of names) {
        const { url, body, again, message, caps } = await send(type, name);
        const text = JSON.stringify(body);
        const claude = name.includes('claude');
        if (type === P.OpenAI || type === P.AzureOpenAI) {
          expect(url).toBe(type === P.OpenAI ? 'https://api.openai.com/v1/responses' : 'https://res.openai.azure.com/openai/v1/responses');
          expect(body).toMatchObject({ store: false, tool_choice: 'required', reasoning: { effort: 'low' } });
          expect(body.max_output_tokens).toBeGreaterThan(4096);
          // Nothing is stored there, so no stored item may be named, and no empty reply sent.
          expect(JSON.stringify(again)).not.toMatch(/"(fc|rs|msg|resp)_1"/);
          expect((again.input as { type: string }[]).map(item => item.type)).toEqual(['message', 'message', 'function_call', 'function_call_output', 'message', 'function_call', 'function_call_output']);
          expect(readUsage(message)).toMatchObject({ inputTokens: 5000, cacheReadTokens: 4000, reasoningTokens: 10 });
        }
        if (claude || name.includes('gpt-6')) expect(text).not.toMatch(/"(temperature|top_p|topP|top_k)"/);
        if (claude) expect(caps.forceToolChoice).toBe(false);
        if (type === P.DeepSeek) expect(body).toMatchObject({ thinking: { type: 'disabled' }, tool_choice: 'required' });
        if (type === P.Grok) expect(body).toMatchObject({ reasoning_effort: 'low', tool_choice: 'required' });
        if (type === P.Groq || type === P.Cerebras) {
          expect(body).toMatchObject({ reasoning_effort: 'low', tool_choice: 'required' });
          expect(body.max_completion_tokens).toBeGreaterThan(4096);
        }
        if (type === P.Llama) {
          expect(url).toBe('https://api.meta.ai/v1/chat/completions');
          expect(body.reasoning_effort).toBe('low');
          expect(body).not.toHaveProperty('tool_choice');
          expect(body.max_tokens).toBeGreaterThan(4096);
        }
        if (type === P.Gemini || type === P.VertexAI) {
          expect(text).toContain('"thinkingLevel":"');
          expect(text).not.toContain('thinkingBudget');
        }
      }
    });
  }

  it('an Azure resource outside .com is called at its own address', async () => {
    const urls: string[] = [];
    wire = (async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify(openai), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const provider = { type: P.AzureOpenAI, name: 'Azure', apiKey: 'k', baseUrl: 'https://res.openai.azure.us/', azureDeploymentNames: ['gpt-4.1'], azureApiVersion: '2025-04-01-preview' };
    await createChatModel(provider, { provider: P.AzureOpenAI, modelName: 'gpt-4.1' }).invoke('hi');
    expect(urls).toEqual(['https://res.openai.azure.us/openai/deployments/gpt-4.1/chat/completions?api-version=2025-04-01-preview']);
  });

  it('an effort the model does not have is sent as the nearest one it has', async () => {
    expect((await send(P.Grok, 'grok-4.3', 'high')).body.reasoning_effort).toBe('medium');
    expect((await send(P.OpenAI, 'gpt-5.1')).body).toMatchObject({ reasoning_effort: 'none', tool_choice: 'required' });
  });
});
