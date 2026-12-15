import {
  type ProviderConfig,
  type ModelConfig,
  ProviderTypeEnum,
  type GeneralSettingsConfig,
  geminiThinkingBudget,
  isEffortClaude,
  getLlmCapabilities,
  isOpenAIReasoningModel,
} from '@extension/storage';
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

function googleLimits(modelConfig: ModelConfig): { maxOutputTokens: number; maxReasoningTokens?: number } {
  if (getLlmCapabilities(ProviderTypeEnum.Gemini, modelConfig.modelName).reasoning !== 'gemini_budget') {
    return { maxOutputTokens: maxTokens };
  }
  const budget = geminiThinkingBudget(modelConfig.reasoningEffort, modelConfig.modelName);
  return { maxOutputTokens: maxTokens + budget, maxReasoningTokens: budget };
}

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

type ChatLlamaConstructorArgs = ConstructorParameters<typeof ChatOpenAI>[0];

type LlamaMetric = {
  metric: string;
  value: number;
};

type LlamaApiResponse = {
  id?: string;
  completion_message?: {
    content?: {
      text?: string;
    };
    stop_reason?: string;
  };
  metrics?: LlamaMetric[];
};

type ChatRequest = {
  model?: string;
} & Record<string, unknown>;

// Custom ChatLlama class to handle Llama API response format
class ChatLlama extends ChatOpenAI {
  constructor(args: ChatLlamaConstructorArgs) {
    super(args);
  }

  // Override the completionWithRetry method to intercept and transform the response
  async completionWithRetry(request: ChatRequest, options?: Record<string, unknown>): Promise<unknown> {
    try {
      // Make the request using the parent's implementation
      const parentCompletionWithRetry = (ChatOpenAI.prototype as unknown as {
        completionWithRetry: (this: ChatOpenAI, request: ChatRequest, options?: Record<string, unknown>) => Promise<unknown>;
      }).completionWithRetry;

      const response = (await parentCompletionWithRetry.call(this, request, options)) as
        | LlamaApiResponse
        | unknown;

      // Check if this is a Llama API response format
      if (typeof response === 'object' && response !== null && 'completion_message' in response) {
        const llamaResponse = response as LlamaApiResponse;
        const contentText = llamaResponse.completion_message?.content?.text;

        if (!contentText) {
          return response;
        }

        // Transform Llama API response to OpenAI format
        const transformedResponse = {
          id: llamaResponse.id || 'llama-response',
          object: 'chat.completion',
          created: Date.now(),
          model: request.model || 'unknown',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: contentText,
              },
              finish_reason: llamaResponse.completion_message?.stop_reason || 'stop',
            },
          ],
          usage: {
            prompt_tokens: llamaResponse.metrics?.find(metric => metric.metric === 'num_prompt_tokens')?.value || 0,
            completion_tokens:
              llamaResponse.metrics?.find(metric => metric.metric === 'num_completion_tokens')?.value || 0,
            total_tokens: llamaResponse.metrics?.find(metric => metric.metric === 'num_total_tokens')?.value || 0,
          },
        };

        return transformedResponse;
      }

      return response;
    } catch (error: unknown) {
      console.error(`[ChatLlama] Error during API call:`, error);
      throw error;
    }
  }
}

function createOpenAIChatModel(
  providerConfig: ProviderConfig,
  modelConfig: ModelConfig,
  // Add optional extra fetch options for headers etc.
  extraFetchOptions: { headers?: Record<string, string> } | undefined,
  callbacks?: BaseCallbackHandler[],
): BaseChatModel {
  const args: {
    model: string;
    apiKey?: string;
    maxRetries?: number;
    // Configuration should align with ClientOptions from @langchain/openai
    configuration?: Record<string, unknown>;
    modelKwargs?: {
      max_completion_tokens: number;
      reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
    };
    topP?: number;
    temperature?: number;
    maxTokens?: number;
  } = {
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

  // O series models have different parameters
  if (isOpenAIReasoningModel(modelConfig.modelName)) {
    args.modelKwargs = {
      max_completion_tokens: maxTokens,
    };

    // Add reasoning_effort parameter for o-series models if specified
    if (modelConfig.reasoningEffort) {
      // if it's gpt-5.1, we need to convert minimal to none, it doesn't support minimal
      if (modelConfig.modelName.includes('gpt-5.1') && modelConfig.reasoningEffort === 'minimal') {
        args.modelKwargs.reasoning_effort = 'none';
      } else {
        args.modelKwargs.reasoning_effort = modelConfig.reasoningEffort;
      }
    }
  } else {
    args.topP = (modelConfig.parameters?.topP ?? 0.1) as number;
    args.temperature = (modelConfig.parameters?.temperature ?? 0.1) as number;
    args.maxTokens = maxTokens;
  }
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

  // Use AzureChatOpenAI with specific parameters
  const args = {
    azureOpenAIApiInstanceName: instanceName, // Derived from endpoint
    azureOpenAIApiDeploymentName: deploymentName,
    azureOpenAIApiKey: providerConfig.apiKey,
    azureOpenAIApiVersion: providerConfig.azureApiVersion,
    // For Azure, the model name should be the deployment name itself
    model: deploymentName, // Set model = deployment name to fix Azure requests
    maxRetries: 0,
    // For O series models, use modelKwargs instead of temperature/topP
    ...(isOSeriesModel
      ? {
        modelKwargs: {
          max_completion_tokens: maxTokens,
          // Add reasoning_effort parameter for Azure o-series models if specified
          ...(modelConfig.reasoningEffort ? { reasoning_effort: modelConfig.reasoningEffort } : {}),
        },
      }
      : {
        temperature,
        topP,
        maxTokens,
      }),
    // DO NOT pass baseUrl or configuration here
  };
  // console.log('[createChatModel] Azure args passed to AzureChatOpenAI:', args);
  return new AzureChatOpenAI({ ...args, callbacks });
}

// create a chat model based on the agent name, the model name and provider
export function createChatModel(
  providerConfig: ProviderConfig,
  modelConfig: ModelConfig,
  generalSettings?: GeneralSettingsConfig,
): BaseChatModel {
  const callbacks: BaseCallbackHandler[] = [];
  if (generalSettings?.enableTracing && generalSettings.langsmithApiKey) {
    try {
      const client = new Client({
        apiKey: generalSettings.langsmithApiKey,
        apiUrl: generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com',
      });

      if (typeof globalThis.process !== 'undefined' && globalThis.process.env) {
        globalThis.process.env.LANGSMITH_TRACING = 'true';
        globalThis.process.env.LANGSMITH_ENDPOINT = generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com';
        globalThis.process.env.LANGSMITH_API_KEY = generalSettings.langsmithApiKey;
        globalThis.process.env.LANGSMITH_PROJECT = generalSettings.langsmithProject || 'web-surfer';
        globalThis.process.env.LANGCHAIN_TRACING_V2 = 'true';
        globalThis.process.env.LANGCHAIN_API_KEY = generalSettings.langsmithApiKey;
        globalThis.process.env.LANGCHAIN_PROJECT = generalSettings.langsmithProject || 'web-surfer';
        globalThis.process.env.LANGCHAIN_CALLBACKS_BACKGROUND = 'false';
      }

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
      if (providerConfig.baseUrl) {
        const match = providerConfig.baseUrl.match(/projects\/([^/]+)\/locations\/([^/]+)/);
        if (match) {
          args.project = match[1];
          args.location = match[2];
        }
      }
      // An OAuth access token (e.g. `gcloud auth print-access-token`) must be sent as a Bearer
      // header; passed as apiKey the library sends X-Goog-Api-Key and Vertex returns 401.
      // ponytail: gcloud tokens expire after ~1h, dev-only; users need an API key or service-account credentials.
      if (providerConfig.apiKey?.startsWith('ya29.')) {
        args.authOptions = { accessToken: providerConfig.apiKey, credentials: { project_id: args.project } };
        delete args.apiKey;
      }
      return new ChatVertexAI(args) as BaseChatModel;
    }
    case ProviderTypeEnum.Grok: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxTokens,
        maxRetries: 0,
        configuration: {},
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
        maxTokens,
        maxRetries: 0,
        callbacks,
      };
      return new ChatGroq(args);
    }
    case ProviderTypeEnum.Cerebras: {
      const args = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        temperature,
        topP,
        maxTokens,
        maxRetries: 0,
        callbacks,
      };
      return new ChatCerebras(args);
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
      return new ChatOllama(args);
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
    case ProviderTypeEnum.Llama: {
      // Llama API has a different response format, use custom ChatLlama class
      const args: {
        model: string;
        apiKey?: string;
        maxRetries?: number;
        configuration?: Record<string, unknown>;
        topP?: number;
        temperature?: number;
        maxTokens?: number;
        callbacks: BaseCallbackHandler[];
      } = {
        model: modelConfig.modelName,
        apiKey: providerConfig.apiKey,
        maxRetries: 0,
        topP: (modelConfig.parameters?.topP ?? 0.1) as number,
        temperature: (modelConfig.parameters?.temperature ?? 0.1) as number,
        maxTokens,
        callbacks,
      };

      const configuration: Record<string, unknown> = {};
      if (providerConfig.baseUrl) {
        configuration.baseURL = providerConfig.baseUrl;
      }
      args.configuration = configuration;

      return new ChatLlama(args);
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
        return new ChatBedrockConverse({
          ...args,
          temperature: undefined,
          topP: undefined,
          maxTokens: EFFORT_CLAUDE_MAX_TOKENS,
          additionalModelRequestFields: { output_config: { effort: anthropicEffort(modelConfig.reasoningEffort) } },
        }) as unknown as BaseChatModel;
      }
      return new ChatBedrockConverse(args) as unknown as BaseChatModel;
    }
    default: {
      // by default, we think it's a openai-compatible provider
      // Pass undefined for extraFetchOptions for default/custom cases
      return createOpenAIChatModel(providerConfig, modelConfig, undefined, callbacks);
    }
  }
}
