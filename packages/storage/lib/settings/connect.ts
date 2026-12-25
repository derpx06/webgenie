import { agentModelStore, type ModelConfig } from './agentModels';
import { getLlmCapabilities } from './llmCapabilities';
import { getDefaultAgentModelParams, getDefaultProviderConfig, llmProviderStore, type ProviderConfig } from './llmProviders';
import { checkProvider, mergeModelLists, type ProviderCheck } from './modelCatalog';
import { speechToTextModelStore } from './speechToText';
import { AgentNameEnum, llmProviderModelNames, ProviderTypeEnum } from './types';

/** Where each service hands out keys, for the link beside a key field. */
export const PROVIDER_KEY_PAGES: Partial<Record<string, string>> = {
  [ProviderTypeEnum.OpenAI]: 'https://platform.openai.com/api-keys',
  [ProviderTypeEnum.Anthropic]: 'https://console.anthropic.com/settings/keys',
  [ProviderTypeEnum.Gemini]: 'https://aistudio.google.com/apikey',
  [ProviderTypeEnum.VertexAI]: 'https://console.cloud.google.com/apis/credentials',
  [ProviderTypeEnum.DeepSeek]: 'https://platform.deepseek.com/api_keys',
  [ProviderTypeEnum.Grok]: 'https://console.x.ai',
  [ProviderTypeEnum.Groq]: 'https://console.groq.com/keys',
  [ProviderTypeEnum.Cerebras]: 'https://cloud.cerebras.ai',
  [ProviderTypeEnum.OpenRouter]: 'https://openrouter.ai/keys',
  [ProviderTypeEnum.Llama]: 'https://dev.meta.ai',
};

/** How each service's keys begin. A plain `sk-` is not listed: OpenAI's older keys and DeepSeek's both start so. */
const KEY_STARTS: [RegExp, ProviderTypeEnum][] = [
  [/^sk-ant-/, ProviderTypeEnum.Anthropic],
  [/^sk-or-/, ProviderTypeEnum.OpenRouter],
  [/^sk-(proj|svcacct|admin)-/, ProviderTypeEnum.OpenAI],
  [/^(AIza|AQ\.)/, ProviderTypeEnum.Gemini],
  [/^gsk_/, ProviderTypeEnum.Groq],
  [/^xai-/, ProviderTypeEnum.Grok],
  [/^csk-/, ProviderTypeEnum.Cerebras],
];

/** The service a pasted key belongs to, or null when its start does not say. */
export const providerOfKey = (key: string): ProviderTypeEnum | null => KEY_STARTS.find(([start]) => start.test(key.trim()))?.[1] ?? null;

/**
 * What takes over when a model is overloaded or gone and the user named no backup: the next model down at the same
 * service, on the same key. Only ever a smaller one, so a task is never moved to a model that may cost more.
 */
const STAND_INS: Record<string, string> = {
  'gemini-4-carbon': 'gemini-4-neon',
  'gemini-4-neon': 'gemini-helium',
  'gemini-helium': 'gemini-4-hydrogen',
  'gemini-4-hydrogen': 'gemini-3.8-flash',
  'gemini-3.1-pro-preview': 'gemini-3.8-flash',
  'gemini-3.8-flash': 'gemini-3.5-flash',
  'gemini-3.5-flash': 'gemini-3.5-flash-lite',
  'claude-fable-5-2': 'claude-opus-5-6',
  'claude-opus-5-6': 'claude-sonnet-5-6',
  'claude-sonnet-5-6': 'claude-haiku-5-5',
  'claude-opus-5-5': 'claude-sonnet-5-5',
  'claude-sonnet-5-5': 'claude-haiku-5-5',
  'gpt-6.3-astra': 'gpt-6.2-sol',
  'gpt-6.2-sol': 'gpt-6.1-terra',
  'gpt-6.1-terra': 'gpt-6-luna',
  'grok-4.7': 'grok-4.3',
  'deepseek-v4-pro': 'deepseek-flash',
  'openai/gpt-oss-120b': 'openai/gpt-oss-20b',
  'muse-wonder-1.0': 'muse-spark-1.3',
  'muse-spark-1.3': 'muse-ember-1.1',
};

/**
 * Models their service has closed, or has announced it will, and what it names in their place. A role set to one of
 * these a while ago would fail on every task, and the list saved with it holds only names of the same age.
 */
const REPLACED: Partial<Record<string, [RegExp, string][]>> = {
  [ProviderTypeEnum.OpenAI]: [
    [/^(gpt-5-mini|gpt-5-nano|gpt-4)/, 'gpt-6-luna'],
    [/^gpt-5/, 'gpt-6.1-terra'],
  ],
  [ProviderTypeEnum.DeepSeek]: [[/^deepseek-(chat|reasoner)$/, 'deepseek-flash']],
  [ProviderTypeEnum.Grok]: [[/^grok-([23]|4$|4-)/, 'grok-4.3']],
  [ProviderTypeEnum.Groq]: [[/^llama-/, 'openai/gpt-oss-120b']],
  [ProviderTypeEnum.Cerebras]: [[/^(llama|zai-|qwen-3-)/, 'gpt-oss-120b']],
  [ProviderTypeEnum.Llama]: [[/^llama-/i, 'muse-spark-1.3']],
  [ProviderTypeEnum.Anthropic]: [[/^claude-(3|(opus|sonnet)-4)/, 'claude-sonnet-5-6']],
  [ProviderTypeEnum.Bedrock]: [[/claude-(3|(opus|sonnet)-4)/, 'global.anthropic.claude-sonnet-5-6']],
};

/** The stand-in for a role's model that its service offers, or null. */
export function standInModel(main: ModelConfig, provider: Pick<ProviderConfig, 'modelNames' | 'type'>): ModelConfig | null {
  for (let name = STAND_INS[main.modelName]; name; name = STAND_INS[name]) {
    if (provider.modelNames?.includes(name)) return { ...main, modelName: name };
  }
  const successor = REPLACED[provider.type ?? main.provider]?.find(([old]) => old.test(main.modelName))?.[1];
  return successor ? { ...main, modelName: successor } : null;
}

export type ReasoningEffort = 'minimal' | 'low' | undefined;

/**
 * Gives the planner and the navigator the provider's first model, for each role that has none yet: saving a key that
 * configures nothing left new users on a welcome screen that never went away. A role already chosen is never overwritten,
 * unless its service is no longer connected (every task then failed). Returns what was assigned.
 */
export async function assignDefaultAgentModels(
  provider: string,
  config: ProviderConfig,
): Promise<Partial<Record<AgentNameEnum, { modelName: string; effort: ReasoningEffort }>>> {
  const assigned: Partial<Record<AgentNameEnum, { modelName: string; effort: ReasoningEffort }>> = {};
  const modelName = config.modelNames?.[0] ?? config.azureDeploymentNames?.[0];
  if (!modelName) return assigned;
  for (const agent of [AgentNameEnum.Navigator, AgentNameEnum.Planner]) {
    try {
      const current = await agentModelStore.getAgentModel(agent);
      if (current && (await llmProviderStore.hasProvider(current.provider))) continue;
      const reasoning = getLlmCapabilities(config.type ?? provider, modelName).reasoning;
      const effort: ReasoningEffort = reasoning === 'none' ? undefined : reasoning === 'openai_effort' && agent === AgentNameEnum.Navigator ? 'minimal' : 'low';
      await agentModelStore.setAgentModel(agent, {
        provider,
        modelName,
        parameters: getDefaultAgentModelParams(provider, agent),
        reasoningEffort: effort,
      });
      assigned[agent] = { modelName, effort };
    } catch (error) {
      console.error(`Could not assign a default model for ${agent}:`, error);
    }
  }
  return assigned;
}

/**
 * Connects a built-in key-only service in one step (the side panel's first run): checks the key by reading the
 * service's model list, saves the service with that list, and gives both roles a model. Returns null once saved, or the
 * check that failed (a wrong key, no access, a limit, no connection), with nothing saved; `force` saves it anyway.
 */
export async function connectProvider(provider: string, apiKey: string, force = false): Promise<Exclude<ProviderCheck, { status: 'ok' }> | null> {
  const config: ProviderConfig = { ...getDefaultProviderConfig(provider), apiKey: apiKey.trim(), createdAt: Date.now() };
  const check = await checkProvider(config.type as ProviderTypeEnum, config);
  if (check.status !== 'ok' && !force) return check;
  const live = check.status === 'ok' ? check.models : [];
  if (live.length) config.modelNames = mergeModelLists(llmProviderModelNames[provider as keyof typeof llmProviderModelNames] ?? [], live);
  await llmProviderStore.setProvider(provider, config);
  await assignDefaultAgentModels(provider, config);
  return null;
}

/**
 * Removes a service and its key. Roles that used it move to another connected service, or are left unset when there is
 * none, so the panel asks for a service instead of every task failing on a missing one.
 */
export async function disconnectProvider(provider: string): Promise<void> {
  await llmProviderStore.removeProvider(provider);
  for (const agent of Object.values(AgentNameEnum)) {
    if ((await agentModelStore.getAgentModel(agent))?.provider === provider) await agentModelStore.resetAgentModel(agent);
  }
  if ((await speechToTextModelStore.getSpeechToTextModel())?.provider === provider) await speechToTextModelStore.resetSpeechToTextModel();
  for (const [id, config] of Object.entries(await llmProviderStore.getAllProviders())) await assignDefaultAgentModels(id, config);
}
