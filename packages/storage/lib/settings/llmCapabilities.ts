import { ProviderTypeEnum } from './types';

export type ReasoningControl = 'none' | 'openai_effort' | 'gemini_budget' | 'anthropic_effort';
export type ReasoningEffortLevel = 'minimal' | 'low' | 'medium' | 'high';

/** What a provider tells a refused caller: rate-limit headers, a hint inside the error body, or nothing at all. */
export type RateLimitSignals = 'headers' | 'body-hint' | 'none';

/**
 * How a provider caches a prompt prefix that does not change between calls:
 * - `none`: it does not, so only the request size matters.
 * - `implicit`: automatic on a matching prefix (Gemini).
 * - `implicit-key`: automatic, and a stable key steers the request to the machine that holds the prefix (OpenAI).
 * - `explicit-marker`: nothing is cached until the request marks where the prefix ends, with `cache_control` on a block
 *   (Anthropic, and Claude or Gemini models behind OpenRouter). A single top-level marker caches up to the last block,
 *   which here is the page that changes every call: each call paid for a write and read nothing back.
 * - `cache-point`: the same, as `{cachePoint}` blocks (Bedrock's Converse API, Claude and Nova models).
 */
export type PromptCacheKind = 'none' | 'implicit' | 'implicit-key' | 'explicit-marker' | 'cache-point';

/** What the agent may rely on for a provider/model, verified against the installed LangChain adapters. */
export interface LlmCapabilities {
  /** Which provider serves this model; traces carry it, so a run says what it ran on. */
  provider: string;
  /** Native tool calling through LangChain bindTools. */
  nativeTools: boolean;
  /** Accepts a forced tool choice (LangChain tool_choice "any"). */
  forceToolChoice: boolean;
  /** How ModelConfig.reasoningEffort maps onto the provider. */
  reasoning: ReasoningControl;
  /** Accepts audio input parts (speech-to-text). */
  audioInput: boolean;
  /** Reads image parts (screenshots). */
  vision: boolean;
  /** Ceiling for one model call; the agent shortens it to what this model is measured to need. A retry gets 1.5 × more. */
  callTimeoutMs: number;
  /** What a 429 from this provider carries, so backoff follows the server rather than a guess. */
  rateLimitSignals: RateLimitSignals;
  /**
   * The endpoints this model can be served from, the configured one first. With more than one, a call refused or
   * timed out on the first retries on the next; with none or one there is nowhere else to go.
   */
  endpoints: string[];
  /** Whether a slow call may be duplicated. `off` for a server with a single queue, where the duplicate only waits. */
  hedge: 'off' | 'auto';
  /** How a stable prefix is cached here. */
  promptCache: PromptCacheKind;
  /** Tokens the prefix must reach before this provider caches it at all; 0 when it does not cache. */
  minCacheTokens: number;
}

// ChatBedrockConverse rejects tool_choice "any" for other models.
const BEDROCK_FORCED_TOOL_MODELS = /claude-3|claude-4|opus-4|sonnet-4|mistral-large/i;

/**
 * Claude models that think by default and are steered by an effort level: Claude 5 and later, Fable and Mythos (on the
 * Claude API, Bedrock and OpenRouter-style ids alike). They return 400 for temperature, top_p, top_k and
 * `thinking: disabled`, and from 5.5 on for a forced tool choice, so none of those is sent to them.
 */
export function isEffortClaude(modelName: string): boolean {
  return /claude-(?:(?:opus|sonnet|haiku)-[5-9]|fable|mythos)/i.test(modelName);
}

export function isOpenAIReasoningModel(modelName: string): boolean {
  let name = modelName.includes('>') ? modelName.split('>')[1] : modelName;
  if (name.startsWith('openai/')) name = name.substring(7);
  return /^(o\d|gpt-([6-9]|\d\d))/.test(name) || (name.startsWith('gpt-5') && !name.startsWith('gpt-5-chat'));
}

/**
 * OpenAI models whose tools work only through the Responses API: from GPT-5.4 on, Chat Completions takes tools only with
 * reasoning off, and the GPT-6 models cannot turn it off.
 */
export function needsResponsesApi(modelName: string): boolean {
  return /^gpt-(5\.([4-9]|\d\d)|[6-9]|\d\d)/.test(modelName);
}

/** The effort to send in `reasoning_effort`: each family refuses the levels it does not have with a 400. */
export function openAIEffort(effort: ReasoningEffortLevel, modelName: string): 'none' | ReasoningEffortLevel {
  const name = modelName.replace(/^.*[/>]/, '');
  if (effort === 'high' && name.startsWith('grok-4.3')) return 'medium';
  if (effort !== 'minimal' || /^gpt-5(-|$)/.test(name)) return effort;
  return /^gpt-5\.\d/.test(name) ? 'none' : 'low';
}

/** Models outside OpenAI that think before they answer and take `reasoning_effort` at their own service. */
const EFFORT_ELSEWHERE = /grok-(4\.[3-9]|[5-9])|gpt-oss|qwen-?3\.[6-9]|muse-/i;

export function getLlmCapabilities(providerType: string | undefined, modelName: string): LlmCapabilities {
  const tools = (nativeTools: boolean, forceToolChoice = nativeTools): LlmCapabilities => ({
    provider: providerType ?? 'unknown',
    nativeTools,
    forceToolChoice,
    reasoning: 'none',
    audioInput: false,
    vision: true,
    callTimeoutMs: 30_000,
    rateLimitSignals: 'none',
    endpoints: [],
    hedge: 'auto',
    promptCache: 'none',
    minCacheTokens: 0,
  });
  // Models that think at length before answering need far longer than fast chat models.
  const slowThinker = /\bpro\b|-pro|reasoner|deepseek-r1|opus/i.test(modelName) || isOpenAIReasoningModel(modelName);

  switch (providerType) {
    case ProviderTypeEnum.OpenAI:
    case ProviderTypeEnum.AzureOpenAI:
    case ProviderTypeEnum.OpenRouter:
    case ProviderTypeEnum.CustomOpenAI:
      // OpenRouter passes a block's `cache_control` on to Claude and Gemini models, which cache nothing without it.
      if (providerType === ProviderTypeEnum.OpenRouter && /^(anthropic|google)\//.test(modelName)) {
        return {
          ...tools(true, !isEffortClaude(modelName)),
          callTimeoutMs: slowThinker || isEffortClaude(modelName) ? 90_000 : 30_000,
          rateLimitSignals: 'headers',
          promptCache: 'explicit-marker',
          minCacheTokens: 1024,
        };
      }
      return {
        ...tools(true, !isEffortClaude(modelName)),
        reasoning: isOpenAIReasoningModel(modelName) ? 'openai_effort' : 'none',
        callTimeoutMs: slowThinker ? 90_000 : 30_000,
        // `Retry-After` and `x-ratelimit-*` on every refusal; caching is automatic from 1,024 tokens and a stable
        // key keeps a task's calls on the machine that holds its prefix.
        rateLimitSignals: 'headers',
        promptCache: 'implicit-key',
        minCacheTokens: 1024,
      };
    case ProviderTypeEnum.Gemini:
    case ProviderTypeEnum.VertexAI:
      return {
        ...tools(true),
        // Since Helium a name need not carry a version.
        reasoning: /gemini-(2\.5|[3-9]|[a-z])/.test(modelName) ? 'gemini_budget' : 'none',
        audioInput: true,
        callTimeoutMs: slowThinker ? 60_000 : 25_000,
        // The API puts a retryDelay in the error body; Vertex sends nothing at all (0 of 3,064 refusals in run r3).
        rateLimitSignals: providerType === ProviderTypeEnum.Gemini ? 'body-hint' : 'none',
        // Implicit caching is on by default. The minimum prefix differs by model (2,048 to 6,144 tokens); it is a note,
        // not a switch: nothing here depends on a table of model names that the next release would make wrong.
        promptCache: 'implicit',
        minCacheTokens: 4096,
      };
    case ProviderTypeEnum.DeepSeek:
      // DeepSeek caches every repeated prefix on its own (a disk cache, no marker, no key).
      return { ...tools(!(modelName === 'deepseek-reasoner' || modelName.includes('deepseek-r1'))), vision: modelName === 'deepseek-flash', callTimeoutMs: slowThinker ? 90_000 : 30_000, promptCache: 'implicit', minCacheTokens: 64 };
    case ProviderTypeEnum.Ollama:
      // ChatOllama throws on any tool_choice; local models run slowly and most read no images.
      // One model runs one request at a time (OLLAMA_NUM_PARALLEL=1), so a duplicate would only queue behind the first.
      // Without a graphics card, reading one prompt can take minutes (0.6B model, laptop CPU: about 130 tokens a second).
      return { ...tools(true, false), vision: false, callTimeoutMs: 240_000, hedge: 'off' };
    case ProviderTypeEnum.Bedrock: {
      // Every model gets cachePoint blocks. No list of which models take them: one that refuses them is called again
      // without, and remembered for the session (markCachePrefix / BaseAgent), so a new model needs no update here.
      const cache: Partial<LlmCapabilities> = { promptCache: 'cache-point', minCacheTokens: 1024 };
      if (isEffortClaude(modelName)) return { ...tools(true, false), reasoning: 'anthropic_effort', callTimeoutMs: 90_000, ...cache };
      return { ...tools(true, BEDROCK_FORCED_TOOL_MODELS.test(modelName)), vision: /claude|nova-(pro|lite)|llama3-2-(11|90)b/i.test(modelName), ...cache };
    }
    case ProviderTypeEnum.Llama:
      // Meta's own API: `auto` is the only tool choice it takes; every model there thinks and reads images.
      return { ...tools(true, false), reasoning: 'openai_effort', callTimeoutMs: 90_000 };
    case ProviderTypeEnum.Anthropic:
      return {
        ...tools(true, !isEffortClaude(modelName)),
        reasoning: isEffortClaude(modelName) ? 'anthropic_effort' : 'none',
        // Effort-steered models think before every answer.
        callTimeoutMs: slowThinker || isEffortClaude(modelName) ? 90_000 : 30_000,
        // `retry-after` and `anthropic-ratelimit-*` on a refusal; nothing is cached unless the request marks the prefix.
        rateLimitSignals: 'headers',
        promptCache: 'explicit-marker',
        // The minimum is 512 to 4,096 tokens by model; a prefix under it is simply not cached, nothing fails.
        minCacheTokens: 1024,
      };
    case ProviderTypeEnum.Grok:
    case ProviderTypeEnum.Groq:
    case ProviderTypeEnum.Cerebras:
      // Each caches a repeated prefix on its own; a stable prefix is all it needs.
      return {
        ...tools(true),
        reasoning: EFFORT_ELSEWHERE.test(modelName) ? 'openai_effort' : 'none',
        vision: /grok-(4\.|[5-9])|qwen-?3\.[6-9]/i.test(modelName),
        callTimeoutMs: providerType === ProviderTypeEnum.Grok ? 90_000 : 30_000,
        promptCache: 'implicit',
        // Groq and Cerebras cache in 128-token blocks; xAI does not publish its minimum, 1,024 is the common one.
        minCacheTokens: providerType === ProviderTypeEnum.Grok ? 1024 : 128,
      };
    default:
      // Unknown OpenAI-compatible providers; none is known to read images.
      return { ...tools(true), vision: false };
  }
}

/**
 * The thinking level Gemini 3 and later take in place of a token budget. Google calls the budget deprecated for them and
 * warns of 400s; live, 3.5 Flash-Lite with a budget of 1,024 did not think at all in 79 of 113 planning calls. Null for a
 * model that takes the budget. Only some models know "minimal"; "low" is accepted by all.
 */
export function geminiThinkingLevel(effort: ReasoningEffortLevel | undefined, modelName: string): 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | null {
  if (!/gemini-([3-9]|[a-z])/.test(modelName)) return null;
  if (effort === 'minimal') return /gemini-(3(?:\.[156])?-flash|helium)/.test(modelName) ? 'MINIMAL' : 'LOW';
  return effort === 'medium' ? 'MEDIUM' : effort === 'high' ? 'HIGH' : 'LOW';
}

/** Gemini 2.5 thinking budget for a reasoning effort level. Pro cannot turn thinking off (minimum 128). */
export function geminiThinkingBudget(effort: ReasoningEffortLevel | undefined, modelName: string): number {
  switch (effort) {
    case 'minimal':
      return modelName.includes('pro') ? 128 : 0;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    default:
      return 1024;
  }
}
