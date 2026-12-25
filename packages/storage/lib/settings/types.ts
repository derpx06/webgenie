// Agent name, used to identify the agent in the settings
export enum AgentNameEnum {
  Planner = 'planner',
  Navigator = 'navigator',
  /** Optional: takes over a role for the rest of a task when its own model's provider is down or keeps refusing. */
  Fallback = 'fallback',
}

// Provider type, types before CustomOpenAI are built-in providers, CustomOpenAI is a custom provider
// For built-in providers, we will create ChatModel instances with its respective LangChain ChatModel classes
// For custom providers, we will create ChatModel instances with the ChatOpenAI class
export enum ProviderTypeEnum {
  OpenAI = 'openai',
  Anthropic = 'anthropic',
  DeepSeek = 'deepseek',
  Gemini = 'gemini',
  Grok = 'grok',
  Ollama = 'ollama',
  AzureOpenAI = 'azure_openai',
  OpenRouter = 'openrouter',
  Groq = 'groq',
  Cerebras = 'cerebras',
  Llama = 'llama',
  Bedrock = 'bedrock',
  VertexAI = 'vertex_ai',
  CustomOpenAI = 'custom_openai',
}

// Default supported models for each built-in provider
/**
 * The recommended models per provider: what a new provider starts with and the order the list leads with. The options
 * page replaces each list with the provider's own live one (modelCatalog.ts), keeping these first where still offered.
 */
export const llmProviderModelNames = {
  [ProviderTypeEnum.OpenAI]: ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.3-astra'],
  [ProviderTypeEnum.Anthropic]: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  [ProviderTypeEnum.DeepSeek]: ['deepseek-flash', 'deepseek-v4-pro'],
  [ProviderTypeEnum.Gemini]: ['gemini-3.8-flash', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview'],
  [ProviderTypeEnum.Grok]: ['grok-4.7', 'grok-4.3'],
  [ProviderTypeEnum.Ollama]: ['qwen3.8:27b', 'gemma4:12b', 'gpt-oss:20b', 'qwen3:14b'],
  // Suggestions only: an Azure list holds the user's own deployments.
  [ProviderTypeEnum.AzureOpenAI]: ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  [ProviderTypeEnum.OpenRouter]: ['google/gemini-3.8-flash', 'anthropic/claude-sonnet-5.6', 'openai/gpt-6.2-sol', 'google/gemini-helium', 'x-ai/grok-4.7'],
  [ProviderTypeEnum.Groq]: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
  [ProviderTypeEnum.Cerebras]: ['gpt-oss-120b', 'qwen-3.8-27b'],
  // Meta's own service. Its Llama API, and every Llama model on it, closed in July 2026.
  [ProviderTypeEnum.Llama]: ['muse-spark-1.3', 'muse-ember-1.1', 'muse-wonder-1.0'],
  // Cross-region (global.) inference profile ids: bedrock-runtime refuses the bare model ids of these models.
  // Opus 5.6 and Fable need a data-retention setting on the AWS account, so neither comes first.
  [ProviderTypeEnum.Bedrock]: [
    'global.anthropic.claude-sonnet-5-6',
    'global.anthropic.claude-haiku-5-5',
    'global.anthropic.claude-opus-5-5',
    'global.anthropic.claude-opus-5-6',
    'global.anthropic.claude-fable-5-2',
  ],
  [ProviderTypeEnum.VertexAI]: ['gemini-3.8-flash', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview'],
  // Custom OpenAI providers don't have predefined models as they are user-defined
};

// Default parameters for each agent per provider, for providers not specified, use OpenAI parameters
export const llmProviderParameters = {
  [ProviderTypeEnum.OpenAI]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Anthropic]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.3,
      topP: 0.6,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.2,
      topP: 0.5,
    },
  },
  [ProviderTypeEnum.Gemini]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Grok]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Ollama]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.3,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.1,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.AzureOpenAI]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.OpenRouter]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Groq]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Cerebras]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Llama]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
  [ProviderTypeEnum.Bedrock]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.3,
      topP: 0.6,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.2,
      topP: 0.5,
    },
  },
  [ProviderTypeEnum.VertexAI]: {
    [AgentNameEnum.Planner]: {
      temperature: 0.7,
      topP: 0.9,
    },
    [AgentNameEnum.Navigator]: {
      temperature: 0.3,
      topP: 0.85,
    },
  },
};
