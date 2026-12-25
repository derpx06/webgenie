import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { BaseAgent, MARKER_REFUSED_MODELS } from '../base';
import type { AgentContext, AgentOutput } from '../../types';
import type { BasePrompt } from '../../prompts/base';
import type { ToolDefinition } from '../../actions/builder';

const validators = { done: z.object({ text: z.string() }) };
const tools: ToolDefinition[] = [
  { type: 'function', function: { name: 'done', description: 'finish', parameters: { type: 'object', properties: {} } } },
];

class TestAgent extends BaseAgent<string> {
  async execute(): Promise<AgentOutput<string>> {
    const { calls } = await this.invokeWithTools([new HumanMessage('finish')], tools, validators);
    return { id: this.id, result: String(calls[0].args.text) };
  }
}

function createContext() {
  const recordTokenUsage = vi.fn();
  const context = {
    controller: new AbortController(),
    traceCallbacks: [],
    messageManager: { recordTokenUsage },
  } as unknown as AgentContext;
  return { context, recordTokenUsage };
}

describe('BaseAgent tool calling', () => {
  it('records token usage for every model call', async () => {
    const bound = {
      invoke: vi.fn(async () =>
        new AIMessage({
          content: '',
          tool_calls: [{ id: 'a', name: 'done', args: { text: 'ok' }, type: 'tool_call' }],
          usage_metadata: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
        }),
      ),
    };
    const chatLLM = { model: 'test-model', bindTools: vi.fn(() => bound), invoke: vi.fn() } as unknown as BaseChatModel;
    const { context, recordTokenUsage } = createContext();
    const agent = new TestAgent({ chatLLM, context, prompt: {} as BasePrompt }, { id: 'test' });

    expect((await agent.execute()).result).toBe('ok');
    expect(recordTokenUsage).toHaveBeenCalledWith(50, 5, 0);
  });

  it('switches to prompt-rendered tools for the rest of the task when the provider rejects tools', async () => {
    const rejected = Object.assign(new Error('400 "tool_choice" is not supported by this model'), { name: 'BadRequestError' });
    const bindTools = vi.fn(() => ({ invoke: vi.fn(async () => Promise.reject(rejected)) }));
    const chatLLM = {
      model: 'custom-model',
      bindTools,
      invoke: vi.fn(async () => new AIMessage({ content: '{"tool_calls":[{"name":"done","args":{"text":"fallback"}}]}' })),
    } as unknown as BaseChatModel;
    const agent = new TestAgent({ chatLLM, context: createContext().context, prompt: {} as BasePrompt }, { id: 'test' });

    expect((await agent.execute()).result).toBe('fallback');
    expect((await agent.execute()).result).toBe('fallback');
    expect(bindTools).toHaveBeenCalledTimes(1);
  });

  it('asks the usual way when a service refuses to think longer, and stays on its own model', async () => {
    const answer = new AIMessage({ content: '', tool_calls: [{ id: 'a', name: 'done', args: { text: 'usual' }, type: 'tool_call' }] });
    const model = (invoke: () => Promise<AIMessage>) => ({ model: 'thinking-model', bindTools: vi.fn(() => ({ invoke })), invoke: vi.fn() }) as unknown as BaseChatModel;
    const refused = vi.fn(async () => Promise.reject(Object.assign(new Error('400 effort "high" is not supported'), { name: 'BadRequestError' })));
    const usual = vi.fn(async () => answer);
    const backup = vi.fn(async () => answer);
    const agent = new TestAgent({ chatLLM: model(usual), deepLLM: model(refused), fallback: { chatLLM: model(backup) }, context: createContext().context, prompt: {} as BasePrompt }, { id: 'test' });

    agent.thinkHarder = true;
    expect((await agent.execute()).result).toBe('usual');
    expect((await agent.execute()).result).toBe('usual');
    expect(refused).toHaveBeenCalledTimes(1);
    expect(usual).toHaveBeenCalledTimes(2);
    expect(backup).not.toHaveBeenCalled();
  });

  it('does not downgrade on bad requests unrelated to tools', async () => {
    const rejected = Object.assign(new Error('400 invalid temperature'), { name: 'BadRequestError' });
    const chatLLM = {
      model: 'test-model',
      bindTools: vi.fn(() => ({ invoke: vi.fn(async () => Promise.reject(rejected)) })),
      invoke: vi.fn(),
    } as unknown as BaseChatModel;
    const agent = new TestAgent({ chatLLM, context: createContext().context, prompt: {} as BasePrompt }, { id: 'test' });

    await expect(agent.execute()).rejects.toBe(rejected);
  });
});

class CachingAgent extends BaseAgent<string> {
  async execute(): Promise<AgentOutput<string>> {
    const packet = [new SystemMessage('system'), new HumanMessage('the task'), new HumanMessage('the page')];
    const { calls } = await this.invokeWithTools(packet, tools, validators);
    return { id: this.id, result: String(calls[0].args.text) };
  }
}

describe('cache markers are learned per model, not listed', () => {
  const done = new AIMessage({ content: '', tool_calls: [{ id: 'a', name: 'done', args: { text: 'ok' }, type: 'tool_call' }] });
  const marked = (messages: BaseMessage[]) => JSON.stringify(messages.map(m => m.content)).includes('cachePoint');
  const toolMode = { nativeTools: true, forceToolChoice: true, promptCache: 'cache-point' as const };

  it('calls again without markers when a model refuses them, and sends it none for the rest of the session', async () => {
    const refused = Object.assign(new Error('400 ValidationException: extraneous key [cachePoint]'), { name: 'BadRequestError' });
    const invoke = vi.fn(async (messages: BaseMessage[]) => (marked(messages) ? Promise.reject(refused) : done));
    const chatLLM = { model: 'new-model-without-caching', bindTools: vi.fn(() => ({ invoke })), invoke: vi.fn() } as unknown as BaseChatModel;
    const agent = new CachingAgent({ chatLLM, context: createContext().context, prompt: {} as BasePrompt, toolMode }, { id: 'test' });

    expect((await agent.execute()).result).toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(MARKER_REFUSED_MODELS.has('new-model-without-caching')).toBe(true);
    expect((await agent.execute()).result).toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(marked(invoke.mock.calls[2][0] as BaseMessage[])).toBe(false);
  });

  it('keeps the markers and the real error when the request fails without them too', async () => {
    const rejected = Object.assign(new Error('400 invalid temperature'), { name: 'BadRequestError' });
    const invoke = vi.fn(async () => Promise.reject(rejected));
    const chatLLM = { model: 'caching-model', bindTools: vi.fn(() => ({ invoke })), invoke: vi.fn() } as unknown as BaseChatModel;
    const agent = new CachingAgent({ chatLLM, context: createContext().context, prompt: {} as BasePrompt, toolMode }, { id: 'test' });

    await expect(agent.execute()).rejects.toBe(rejected);
    expect(MARKER_REFUSED_MODELS.has('caching-model')).toBe(false);
    expect(marked((invoke.mock.calls[0] as unknown[])[0] as BaseMessage[])).toBe(true);
  });
});
