import {
  type ProviderConfig,
  type ModelConfig,
  ProviderTypeEnum,
  type GeneralSettingsConfig,
  geminiThinkingBudget,
  geminiThinkingLevel,
  isEffortClaude,
  getLlmCapabilities,
  isOpenAIReasoningModel,
  needsResponsesApi,
  openAIEffort,
  googleAccessToken,
  googleTarget,
  isGoogleAccount,
} from '@extension/storage';
import { t } from '@extension/i18n';
import { REPO_URL } from '@extension/shared';
import { ChatOpenAI, AzureChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogle } from '@langchain/google-webauth';
import { ChatXAI } from '@langchain/xai';
import { ChatGroq } from '@langchain/groq';
import { ChatCerebras } from '@langchain/cerebras';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ChatOllama } from '@langchain/ollama';
import { ChatDeepSeek } from '@langchain/deepseek';
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain';
import { ChatBedrockConverse } from '@langchain/aws';
import type { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { Client } from 'langsmith';
import { applyTracingEnv } from './tracing-env';
import { ChatVertexAI } from '@langchain/google-vertexai-web';

if (typeof globalThis.process === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).process = {
    env: {}
  };
}


const maxTokens = 1024 * 4;

// Gemini 2.5+ thinking tokens count against maxOutputTokens, so the answer budget is added on top.
/**
 * The Gemini API (AI Studio) rejects role "function" with a 400 ("Role 'function' is not supported. Please use a valid
 * role: user, model."); the library writes it for every tool result, so every task fell back to prompt-rendered tools
 * and failed to parse replies. The API's own documentation sends tool results as role "user", so that is what goes out.
 * Vertex still accepts "function" and is left alone.
 */
function allowOnlyUserAndModelRoles(model: ChatGoogle): void {
  // The library keeps its fetch on the client both of its connections share.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = (model as any).connection?.client;
  if (!client || typeof client._fetch !== 'function') return;
  const send = client._fetch as typeof fetch;
  client._fetch = (url: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === 'string' && init.body.includes('"function"')) {
      try {
        const body = JSON.parse(init.body);
        if (Array.isArray(body.contents)) {
          for (const turn of body.contents) if (turn?.role === 'function') turn.role = 'user';
          return send(url, { ...init, body: JSON.stringify(body) });
        }
      } catch {
        // not JSON: send as it is
      }
    }
    return send(url, init);
  };
}

/** ChatOllama looks at the signal only between chunks: a stopped call kept the user's own machine generating until its first token. */
class ChatOllamaStoppable extends ChatOllama {
  override async *_streamResponseChunks(...args: Parameters<ChatOllama['_streamResponseChunks']>) {
    const { signal } = args[1];
    if (!signal) return yield* super._streamResponseChunks(...args);
    const shared = this.client as unknown as { fetch: typeof fetch };
    const client = Object.create(shared);
    client.fetch = (url: RequestInfo | URL, init?: RequestInit) =>
      shared.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    yield* super._streamResponseChunks.apply(Object.create(this, { client: { value: client } }), args);
  }
}

/** ChatCerebras never gives the signal to its client; each call gets a view of the client that does. */
class ChatCerebrasStoppable extends ChatCerebras {
  private view(signal: AbortSignal | undefined): this {
    const { completions } = this.client.chat;
    const create = (body: never, options?: object) => completions.create(body, { ...options, signal });
    return Object.create(this, { client: { value: { chat: { completions: { create } } } } });
  }
  override _generate(...args: Parameters<ChatCerebras['_generate']>) {
    return super._generate.apply(this.view(args[1].signal), args);
  }
  override async *_streamResponseChunks(...args: Parameters<ChatCerebras['_streamResponseChunks']>) {
    yield* super._streamResponseChunks.apply(this.view(args[1].signal), args);
  }
}

/** The AWS SDK's browser handler wraps the fetch one for WebSockets (not used here) and drops the options, the signal with them. */
function stoppable(model: ChatBedrockConverse): BaseChatModel {
  const handler = model.client.config.requestHandler as unknown as { handle: unknown; httpHandler?: { handle: (request: unknown, options: unknown) => unknown } };
  if (handler.httpHandler) handler.handle = (request: unknown, options: unknown) => handler.httpHandler!.handle(request, options);
  return model as unknown as BaseChatModel;
}

/**
 * Cancels the network request when a call is abandoned. The library races the signal but never hands it to `fetch`: every
 * call that timed out, lost to its duplicate or was stopped went on in the background, held one of the browser's six
 * connections to the host, and held up the calls after it (live, 37% of a run's input was answered after nobody waited).
 */
function cancelWithSignal(model: ChatGoogle | ChatVertexAI): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { connection, streamedConnection } = model as any;
  for (const each of new Set([connection, streamedConnection])) {
    const build = each._buildOpts.bind(each);
    each._buildOpts = async (data: unknown, options: { signal?: AbortSignal } | undefined, headers: unknown) => ({
      ...(await build(data, options, headers)),
      signal: options?.signal,
    });
  }
  for (const client of new Set([connection.client, streamedConnection.client])) {
    const request = client.request;
    // One view of the shared client per call: a call and its duplicate run side by side, each with its own signal.
    client.request = (options: { signal?: AbortSignal }) => {
      const own = Object.create(client);
      own._fetch = (url: string, init: RequestInit) => client._fetch(url, { ...init, signal: options.signal });
      return request.call(own, options);
    };
  }
}

/** Sends Gemini 3's thinking level, which this version of the library has no option for. */
function sendThinkingLevel(model: ChatGoogle | ChatVertexAI, { reasoningEffort, modelName }: ModelConfig): void {
  const thinkingLevel = geminiThinkingLevel(reasoningEffort, modelName);
  if (!thinkingLevel) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { connection, streamedConnection } = model as any;
  for (const each of new Set([connection, streamedConnection])) {
    const build = each._buildOpts.bind(each);
    each._buildOpts = (data: { generationConfig?: object } | undefined, ...rest: unknown[]) =>
      build(data && { ...data, generationConfig: { ...data.generationConfig, thinkingConfig: { thinkingLevel } } }, ...rest);
  }
}

/** Gives every call a token that is still good: one lasts an hour, and a task or an open chat can outlive it. */
function signEachCall(model: ChatVertexAI, key: string): void {
  // The library reads the token from its client's options at each request, and both of its connections share the client.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = (model as any).connection.client;
  const request = client.request.bind(client);
  client.request = async (options: unknown) => {
    client.options = { ...client.options, accessToken: await googleAccessToken(key) };
    return request(options);
  };
}

function googleLimits(modelConfig: ModelConfig): { maxOutputTokens: number; maxReasoningTokens?: number } {
  if (getLlmCapabilities(ProviderTypeEnum.Gemini, modelConfig.modelName).reasoning !== 'gemini_budget') {
    return { maxOutputTokens: maxTokens };
  }
  // A level names no number of tokens, so the room for it is generous; `thinkingLevel` adds the level to the request.
  if (geminiThinkingLevel(modelConfig.reasoningEffort, modelConfig.modelName)) return { maxOutputTokens: maxTokens + REASONING_ROOM[modelConfig.reasoningEffort ?? 'low'] };
  const budget = geminiThinkingBudget(modelConfig.reasoningEffort, modelConfig.modelName);
  return { maxOutputTokens: maxTokens + budget, maxReasoningTokens: budget };
}

/** Room for an OpenAI reasoning model's thinking, which counts against max_completion_tokens before the answer does. */
const REASONING_ROOM: Record<NonNullable<ModelConfig['reasoningEffort']>, number> = { minimal: 1_000, low: 4_000, medium: 10_000, high: 20_000 };

/** The effort level for a Claude model steered by effort (minimal has no equivalent there, so it maps to low). */
const anthropicEffort = (effort: ModelConfig['reasoningEffort']) => (effort === 'minimal' ? 'low' : effort) ?? 'medium';
/** Output room for an effort-steered Claude model: its thinking counts against max_tokens, before the answer. */
const EFFORT_CLAUDE_MAX_TOKENS = 16_000;

/**
 * ChatAnthropic always sends temperature, top_k, top_p and `thinking: disabled`, and maps a forced tool choice to
 * `any`. Claude 5 and later answer each of those with a 400, so for them only what they accept is sent: thinking stays
 * at the model's default (adaptive), steered by `output_config.effort`, and the tool choice is `auto`.
 */
class ChatAnthropicEffort extends ChatAnthropic {
  override invocationParams(options?: this['ParsedCallOptions']) {
    const params = { ...super.invocationParams(options) } as Record<string, unknown>;
    for (const field of ['temperature', 'top_k', 'top_p', 'thinking']) delete params[field];
    const choice = params.tool_choice as { type?: string } | undefined;
    if (choice && choice.type !== 'auto' && choice.type !== 'none') params.tool_choice = { type: 'auto' };
    return params as ReturnType<ChatAnthropic['invocationParams']>;
  }
}

/**
 * The library's Responses API calls, with what it leaves out put right: it drops a forced tool choice; and a tool call it
 * replays keeps the id of the stored original, which is refused here because nothing is stored (`store: false`, or
 * OpenAI keeps every page the agent read for 30 days).
 */
function fixResponses<T extends ChatOpenAI>(model: T): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const own = model as any;
  const { responses } = own;
  own.fields = { ...own.fields, responses }; // binding tools builds the model again from these
  const params = responses.invocationParams.bind(responses);
  responses.invocationParams = (options?: { tool_choice?: unknown }) => ({
    ...params(options),
    ...(options?.tool_choice === 'any' || options?.tool_choice === 'required' ? { tool_choice: 'required' } : {}),
  });
  const convert = responses._convertMessagesToResponsesParams.bind(responses);
  responses._convertMessagesToResponsesParams = (messages: unknown) =>
    (convert(messages) as Record<string, unknown>[])
      .filter(item => !(item.role === 'assistant' && item.content === ''))
      .map(item => (item.type === 'function_call' ? { ...item, id: undefined } : item));
  return model;
}

/** The output limit and effort for a model of another service that takes `reasoning_effort` (its thinking counts as output). */
function elsewhere({ provider, modelName, reasoningEffort = 'low' }: ModelConfig): { maxTokens: number; modelKwargs?: { reasoning_effort: string } } {
  if (getLlmCapabilities(provider, modelName).reasoning !== 'openai_effort') return { maxTokens };
  return { maxTokens: maxTokens + REASONING_ROOM[reasoningEffort], modelKwargs: { reasoning_effort: openAIEffort(reasoningEffort, modelName) } };
}

/** Adds the effort to every request of a library class that has no option for it. */
function withEffort<T extends ChatGroq | ChatCerebras>(model: T, config: ModelConfig): T {
  const extra = elsewhere(config).modelKwargs;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const own = model as any;
  const params = own.invocationParams.bind(model);
  if (extra) own.invocationParams = (...args: unknown[]) => ({ ...params(...args), ...extra });
  return model;
}

/** What an OpenAI reasoning model is sent beside the messages, for the API its tools work with. */
function openAIReasoning(modelName: string, effort: ModelConfig['reasoningEffort']) {
  const room = maxTokens + REASONING_ROOM[effort ?? 'medium'];
  const level = effort && openAIEffort(effort, modelName);
  return needsResponsesApi(modelName)
    ? { useResponsesApi: true, zdrEnabled: true, modelKwargs: { max_output_tokens: room, ...(level ? { reasoning: { effort: level } } : {}) } }
    : { modelKwargs: { max_completion_tokens: room, ...(level ? { reasoning_effort: level } : {}) } };
}

function createOpenAIChatModel(
  providerConfig: ProviderConfig,
  modelConfig: ModelConfig,
  // Add optional extra fetch options for headers etc.
  extraFetchOptions: { headers?: Record<string, string> } | undefined,
  callbacks?: BaseCallbackHandler[],
): BaseChatModel {
  const args: ConstructorParameters<typeof ChatOpenAI>[0] & object = {
    model: modelConfig.modelName,
    apiKey: providerConfig.apiKey,
    maxRetries: 0,
  };

  const configuration: Record<string, unknown> = {};
  if (providerConfig.baseUrl) {
    configuration.baseURL = providerConfig.baseUrl;
  }
  if (extraFetchOptions?.headers) {
    configuration.defaultHeaders = extraFetchOptions.headers;
  }
  args.configuration = configuration;

  // custom provider may have no api key
  if (providerConfig.apiKey) {
    args.apiKey = providerConfig.apiKey;
  }

  const { modelName, provider } = modelConfig;
  if (isOpenAIReasoningModel(modelName)) {
    // A service that only copies OpenAI's older API (a custom address, OpenRouter) keeps to it.
    const extra = openAIReasoning(provider === ProviderTypeEnum.OpenAI ? modelName : `openai/${modelName}`, modelConfig.reasoningEffort);
    return fixResponses(new ChatOpenAI({ ...args, ...extra, callbacks }));
  }
  const thinks = getLlmCapabilities(providerConfig.type ?? provider, modelName).reasoning === 'openai_effort';
  if (thinks) args.modelKwargs = { reasoning_effort: openAIEffort(modelConfig.reasoningEffort ?? 'low', modelName) };
  // Claude 5 and later refuse both, whoever passes them on.
  if (!isEffortClaude(modelName)) {
    args.topP = (modelConfig.parameters?.topP ?? 0.1) as number;
    args.temperature = (modelConfig.parameters?.temperature ?? 0.1) as number;
  }
  // Most models behind OpenRouter think, and it counts against the same limit as the answer.
  args.maxTokens = maxTokens + (thinks || provider === ProviderTypeEnum.OpenRouter ? REASONING_ROOM[modelConfig.reasoningEffort ?? 'low'] : 0);
  return new ChatOpenAI({ ...args, callbacks });
}

// Function to extract instance name from Azure endpoint URL
function extractInstanceNameFromUrl(url: string): string | null {
  try {
    const parsedUrl = new URL(url);
    const hostnameParts = parsedUrl.hostname.split('.');
    // Expecting format like instance-name.openai.azure.com
    if (hostnameParts.length >= 4 && hostnameParts[1] === 'openai' && hostnameParts[2] === 'azure') {
      return hostnameParts[0];
    }
  } catch (e) {
    console.error('Error parsing Azure endpoint URL:', e);
  }
  return null;
}

// Function to check if a provider ID is an Azure provider
function isAzureProvider(providerId: string): boolean {
  return providerId === ProviderTypeEnum.AzureOpenAI || providerId.startsWith(`${ProviderTypeEnum.AzureOpenAI}_`);
}

// Function to create an Azure OpenAI chat model
function createAzureChatModel(providerConfig: ProviderConfig, modelConfig: ModelConfig, callbacks?: BaseCallbackHandler[]): BaseChatModel {
  const temperature = (modelConfig.parameters?.temperature ?? 0.1) as number;
  const topP = (modelConfig.parameters?.topP ?? 0.1) as number;

  // Validate necessary fields first
  if (
    !providerConfig.baseUrl ||
    !providerConfig.azureDeploymentNames ||
    providerConfig.azureDeploymentNames.length === 0 ||
    !providerConfig.azureApiVersion ||
    !providerConfig.apiKey
  ) {
    throw new Error(
      'Azure configuration is incomplete. Endpoint, Deployment Name, API Version, and API Key are required. Please check settings.',
    );
  }

  // Instead of always using the first deployment name, use the model name from modelConfig
  // which contains the actual model selected in the UI
  const deploymentName = modelConfig.modelName;

  // Validate that the selected model exists in the configured deployments
  if (!providerConfig.azureDeploymentNames.includes(deploymentName)) {
    console.warn(
      `[createChatModel] Selected deployment "${deploymentName}" not found in available deployments. ` +
      `Available: ${JSON.stringify(providerConfig.azureDeploymentNames)}. Using the model anyway.`,
    );
  }

  // Extract instance name from the endpoint URL
  const instanceName = extractInstanceNameFromUrl(providerConfig.baseUrl);
  if (!instanceName) {
    throw new Error(
      `Could not extract Instance Name from Azure Endpoint URL: ${providerConfig.baseUrl}. Expected format like https://<your-instance-name>.openai.azure.com/`,
    );
  }

  // Check if the Azure deployment is using an "o" series model (GPT-4o, etc.)
  const isOSeriesModel = isOpenAIReasoningModel(deploymentName);

  const endpoint = new URL(providerConfig.baseUrl).origin;
  if (needsResponsesApi(deploymentName)) {
    // Azure serves the Responses API at /openai/v1, for every deployment and with no api-version; AzureChatOpenAI asks
    // for it under the deployment's own path, which does not exist.
    return fixResponses(
      new ChatOpenAI({
        model: deploymentName,
        apiKey: providerConfig.apiKey,
        maxRetries: 0,
        configuration: { baseURL: `${endpoint}/openai/v1` },
        ...openAIReasoning(deploymentName, modelConfig.reasoningEffort),
        callbacks,
      }),
    );
  }

  // Use AzureChatOpenAI with specific parameters
  const args = {
    azureOpenAIEndpoint: endpoint, // not the instance name: the library puts that on .azure.com, and .us and .cn exist
    azureOpenAIApiDeploymentName: deploymentName,
    azureOpenAIApiKey: providerConfig.apiKey,
    azureOpenAIApiVersion: providerConfig.azureApiVersion,
    // For Azure, the model name should be the deployment name itself
    model: deploymentName, // Set model = deployment name to fix Azure requests
    maxRetries: 0,
    // For O series models, use modelKwargs instead of temperature/topP
    ...(isOSeriesModel
      ? {
        ...openAIReasoning(deploymentName, modelConfig.reasoningEffort),
      }
      : {
        temperature,
        topP,
        maxTokens,
      }),
    // DO NOT pass baseUrl or configuration here
  };
  // console.log('[createChatModel] Azure args passed to AzureChatOpenAI:', args);
  return fixResponses(new AzureChatOpenAI({ ...args, callbacks }));
}

// create a chat model based on the agent name, the model name and provider
export function createChatModel(
  providerConfig: ProviderConfig,
  modelConfig: ModelConfig,
  generalSettings?: GeneralSettingsConfig,
): BaseChatModel {
  const callbacks: BaseCallbackHandler[] = [];
  applyTracingEnv(generalSettings);
  if (generalSettings?.enableTracing && generalSettings.langsmithApiKey) {
    try {
      const client = new Client({
        apiKey: generalSettings.langsmithApiKey,
        apiUrl: generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com',
      });

      callbacks.push(
        new LangChainTracer({
          projectName: generalSettings.langsmithProject || 'web-surfer',
          client,
        }),
      );
    } catch (err) {
      console.error('[createChatModel] Failed to initialize LangChainTracer:', err);
    }
  }
  const temperature = (modelConfig.parameters?.temperature ?? 0.1) as number;
  const topP = (modelConfig.parameters?.topP ?? 0.1) as number;

  // Check if the provider is an Azure provider with a custom ID (e.g. azure_openai_2)
  const isAzure = isAzureProvider(modelConfig.provider);

  // If this is any type of Azure provider, handle it with the dedicated function
  if (isAzure) {
    return createAzureChatModel(providerConfig, modelConfig, callbacks);
  }

  switch (modelConfig.provider) {
    case ProviderTypeEnum.OpenAI: {
      // Call helper without extra options
      return createOpenAIChatModel(providerConfig, modelConfig, undefined, callbacks);
    }
    case ProviderTypeEnum.Anthropic: {
      // For Opus models, only support temperature, not topP
      // For 4.5 models, only support either temperature or topP, not both, so we only use temperature to align with Opus
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        maxTokens,
        temperature,
        maxRetries: 0,
        clientOptions: {},
        callbacks,
        // The cache markers go on the messages themselves (markCachePrefix in agents/base.ts), not here.
      };
      if (isEffortClaude(modelConfig.modelName)) {
        return new ChatAnthropicEffort({
          ...args,
          maxTokens: EFFORT_CLAUDE_MAX_TOKENS,
          invocationKwargs: { output_config: { effort: anthropicEffort(modelConfig.reasoningEffort) } },
        });
      }
      return new ChatAnthropic(args);
    }
    case ProviderTypeEnum.DeepSeek: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxRetries: 0,
        // Its models think unless told not to, and then refuse a forced tool choice and any earlier tool call sent
        // back without the thinking that led to it.
        modelKwargs: { thinking: { type: 'disabled' } },
        callbacks,
      };
      return new ChatDeepSeek(args) as BaseChatModel;
    }
    case ProviderTypeEnum.Gemini: {
      const model = new ChatGoogle({
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxRetries: 0,
        callbacks,
        ...googleLimits(modelConfig),
        // ponytail: only the host of a custom base URL is used; Vertex endpoints belong to the Vertex AI provider.
        ...(providerConfig.baseUrl ? { endpoint: new URL(providerConfig.baseUrl).host } : {}),
      });
      allowOnlyUserAndModelRoles(model);
      sendThinkingLevel(model, modelConfig);
      cancelWithSignal(model);
      return model;
    }
    case ProviderTypeEnum.VertexAI: {
      // Built up in steps (project, location, OAuth) that the library's constructor type does not list together.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const args: any = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxRetries: 0,
        callbacks,
        ...googleLimits(modelConfig),
      };
      const { project, location } = googleTarget(providerConfig);
      args.location = location;
      // An account (an access token, or the JSON of a service account or gcloud login) is sent as a Bearer header on the
      // project's own address; passed as apiKey the library sends X-Goog-Api-Key and Vertex returns 401.
      const account = isGoogleAccount(providerConfig.apiKey ?? '');
      if (account) {
        if (!project) throw new Error(t('models_err_vertexProject'));
        args.authOptions = { accessToken: 'set per call', credentials: { project_id: project } };
        delete args.apiKey;
      }
      const model = new ChatVertexAI(args);
      sendThinkingLevel(model, modelConfig);
      cancelWithSignal(model);
      if (account) signEachCall(model, providerConfig.apiKey);
      return model as BaseChatModel;
    }
    case ProviderTypeEnum.Grok: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxRetries: 0,
        configuration: {},
        ...elsewhere(modelConfig),
        callbacks,
      };
      return new ChatXAI(args) as BaseChatModel;
    }
    case ProviderTypeEnum.Groq: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxTokens: elsewhere(modelConfig).maxTokens,
        maxRetries: 0,
        callbacks,
      };
      return withEffort(new ChatGroq(args), modelConfig);
    }
    case ProviderTypeEnum.Cerebras: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxCompletionTokens: elsewhere(modelConfig).maxTokens,
        maxRetries: 0,
        callbacks,
      };
      return withEffort(new ChatCerebrasStoppable(args), modelConfig);
    }
    case ProviderTypeEnum.Ollama: {
      const args: {
        model: string;
        apiKey?: string;
        baseUrl: string;
        maxRetries?: number;
        modelKwargs?: { max_completion_tokens: number };
        topP?: number;
        temperature?: number;
        numPredict?: number;
        numCtx: number;
        keepAlive: string;
        callbacks: BaseCallbackHandler[];
      } = {
        model: modelConfig.modelName,
        // required but ignored by ollama
        apiKey: providerConfig.apiKey === '' ? 'ollama' : providerConfig.apiKey,
        baseUrl: providerConfig.baseUrl ?? 'http://localhost:11434',
        maxRetries: 0,
        topP,
        temperature,
        numPredict: maxTokens,
        // ollama usually has a very small context window, so we need to set a large number for agent to work
        // It was set to 128000 in the original code, but it will cause ollama reload the models frequently if you have multiple models working together
        // not sure why, but setting it to 64000 seems to work fine
        // TODO: configure the context window size in model config
        numCtx: 64000,
        // Ollama reuses the prompt prefix it holds in memory (the system prompt and tools of this task), but unloads an
        // idle model after 5 minutes, and a user's answer can take longer than that.
        keepAlive: '30m',
        callbacks,
      };
      return new ChatOllamaStoppable(args);
    }
    case ProviderTypeEnum.OpenRouter: {
      // Call the helper function, passing OpenRouter headers via the third argument
      console.log('[createChatModel] Calling createOpenAIChatModel for OpenRouter');
      return createOpenAIChatModel(
        providerConfig,
        modelConfig,
        {
          headers: {
            'HTTP-Referer': REPO_URL,
            'X-Title': 'WebGenie',
          },
        },
        callbacks,
      );
    }
    case ProviderTypeEnum.Bedrock: {
      const args = {
        region: providerConfig.region || 'us-east-1',
        model: modelConfig.modelName,
        credentials: {
          accessKeyId: providerConfig.apiKey,
          secretAccessKey: providerConfig.bedrockSecretKey || '',
          sessionToken: providerConfig.bedrockSessionToken,
        },
        temperature,
        topP,
        maxTokens,
        maxRetries: 0,
        callbacks,
      };
      if (isEffortClaude(modelConfig.modelName)) {
        // Claude 5 and later on Bedrock refuse sampling parameters too; effort goes through the model's own fields.
        return stoppable(new ChatBedrockConverse({
          ...args,
          temperature: undefined,
          topP: undefined,
          maxTokens: EFFORT_CLAUDE_MAX_TOKENS,
          additionalModelRequestFields: { output_config: { effort: anthropicEffort(modelConfig.reasoningEffort) } },
        }));
      }
      return stoppable(new ChatBedrockConverse(args));
    }
    default: {
      // by default, we think it's a openai-compatible provider
      // Pass undefined for extraFetchOptions for default/custom cases
      return createOpenAIChatModel(providerConfig, modelConfig, undefined, callbacks);
    }
  }
}
