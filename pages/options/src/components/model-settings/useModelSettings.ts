import { useEffect, useState, useRef, useCallback } from 'react';
import {
  llmProviderStore,
  agentModelStore,
  speechToTextModelStore,
  AgentNameEnum,
  llmProviderModelNames,
  ProviderTypeEnum,
  getDefaultDisplayNameFromProviderId,
  getDefaultAgentModelParams,
  getDefaultProviderConfig,
  getProviderTypeByProviderId,
  type ProviderConfig,
  type ProviderCheck,
  getLlmCapabilities,
  fetchProviderModels,
  mergeModelLists,
  withModelEdits,
  checkProvider,
  assignDefaultAgentModels,
  disconnectProvider,
  googleLogin,
  googleTarget,
  isGoogleAccount,
} from '@extension/storage';
import { isAnthropicModel } from './ModelSettingsUtils';
import { t } from '@extension/i18n';

/** What the last save or test of a service came to, shown on its card. `canForce` offers to save it unchecked. */
export interface ProviderNote {
  tone: 'busy' | 'ok' | 'err';
  text: string;
  canForce?: boolean;
}

const without = <T,>(record: Record<string, T>, id: string): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));

/** What is wrong with a form before anything is sent, or null. The background refuses each of these when a task starts. */
const formProblem = (config: ProviderConfig): string | null => {
  const url = config.baseUrl?.trim();
  if (config.type === ProviderTypeEnum.VertexAI) {
    if (config.apiKey.startsWith('{') && !googleLogin(config.apiKey)) return t('models_err_vertexKeyFile');
    // An account works in a project; an API key works without one.
    return isGoogleAccount(config.apiKey) && !googleTarget(config).project ? t('models_err_vertexProject') : null;
  }
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return t('models_err_url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return t('models_err_url');
    if (config.type === ProviderTypeEnum.AzureOpenAI && !/^[^.]+\.openai\.azure\./i.test(parsed.hostname)) return t('models_err_azureUrl');
  }
  return null;
};

/** A check's result in plain words: what happened and what to do about it. */
const checkNote = (check: ProviderCheck, name: string, type: ProviderTypeEnum | undefined): ProviderNote => {
  const note = statusNote(check, name, type);
  return check.status !== 'ok' && check.detail ? { ...note, text: `${note.text} ${t('models_check_reason', [name, check.detail])}` } : note;
};

const statusNote = (check: ProviderCheck, name: string, type: ProviderTypeEnum | undefined): ProviderNote => {
  switch (check.status) {
    case 'ok':
      return check.models.length > 0 ? { tone: 'ok', text: t('models_check_ok', [String(check.models.length)]) } : { tone: 'ok', text: t('models_check_noModels') };
    case 'unchecked':
      return { tone: 'ok', text: t('models_check_unchecked') };
    case 'rejected':
      return { tone: 'err', text: t('models_check_rejected', [name]) };
    case 'denied':
      return { tone: 'err', text: type === ProviderTypeEnum.Ollama ? t('models_check_ollamaOrigins') : t('models_check_denied', [name]) };
    case 'notFound':
      return { tone: 'err', text: type === ProviderTypeEnum.VertexAI ? t('models_check_vertexNotFound') : t('models_check_notFound') };
    case 'busy':
      return { tone: 'err', text: t('models_check_busy', [name]) };
    default:
      return { tone: 'err', text: type === ProviderTypeEnum.Ollama ? t('models_check_ollamaDown') : t('models_check_unreachable', [name]) };
  }
};

export const useModelSettings = (_isDarkMode: boolean) => {
  void _isDarkMode;
  const [providers, setProviders] = useState<Record<string, ProviderConfig>>({});
  const [modifiedProviders, setModifiedProviders] = useState<Set<string>>(new Set());
  const [providersFromStorage, setProvidersFromStorage] = useState<Set<string>>(new Set());
  const [selectedModels, setSelectedModels] = useState<Record<AgentNameEnum, string>>({
    [AgentNameEnum.Navigator]: '',
    [AgentNameEnum.Planner]: '',
    [AgentNameEnum.Fallback]: '',
  });
  const [modelParameters, setModelParameters] = useState<Record<AgentNameEnum, { temperature: number; topP: number }>>({
    [AgentNameEnum.Navigator]: { temperature: 0, topP: 0 },
    [AgentNameEnum.Planner]: { temperature: 0, topP: 0 },
    [AgentNameEnum.Fallback]: { temperature: 0, topP: 0 },
  });

  const [reasoningEffort, setReasoningEffort] = useState<
    Record<AgentNameEnum, 'minimal' | 'low' | 'medium' | 'high' | undefined>
  >({
    [AgentNameEnum.Navigator]: undefined,
    [AgentNameEnum.Planner]: undefined,
    [AgentNameEnum.Fallback]: undefined,
  });
  const [newModelInputs, setNewModelInputs] = useState<Record<string, string>>({});
  const [isProviderSelectorOpen, setIsProviderSelectorOpen] = useState(false);
  const newlyAddedProviderRef = useRef<string | null>(null);
  const [notes, setNotes] = useState<Record<string, ProviderNote>>({});
  const [movedNote, setMovedNote] = useState('');
  const modifiedRef = useRef(modifiedProviders);
  modifiedRef.current = modifiedProviders;
  const [visibleApiKeys, setVisibleApiKeys] = useState<Record<string, boolean>>({});
  const [availableModels, setAvailableModels] = useState<
    Array<{ provider: string; providerName: string; model: string }>
  >([]);
  const [selectedSpeechToTextModel, setSelectedSpeechToTextModel] = useState<string>('');

  const getErrorMessage = (error: unknown): string => {
    if (error instanceof Error && error.message) {
      return error.message;
    }
    if (typeof error === 'string' && error.trim()) {
      return error;
    }
    return t('models_err_save');
  };

  /**
   * The provider's live model list, recommended models first, or null when it has none or cannot be read now. A
   * hard-coded list went stale as providers retired models, and tasks then failed with a 404 for the chosen model.
   */
  const liveModelNames = async (provider: string, config: ProviderConfig): Promise<string[] | null> => {
    const type = config.type ?? getProviderTypeByProviderId(provider);
    const live = await fetchProviderModels(type, config);
    return live && recommendedFirst(type, live);
  };

  const recommendedFirst = (type: ProviderTypeEnum | undefined, live: string[]) =>
    mergeModelLists(llmProviderModelNames[type as keyof typeof llmProviderModelNames] ?? [], live);

  /** Moves an agent off a model its service no longer lists, onto the first one it does, and says so on the page. */
  const moveOffMissingModels = async (provider: string) => {
    const saved = await llmProviderStore.getProvider(provider);
    const names = saved?.modelNames ?? saved?.azureDeploymentNames;
    if (!names?.length) return;
    const moved: string[] = [];
    for (const agentName of Object.values(AgentNameEnum)) {
      const chosen = await agentModelStore.getAgentModel(agentName);
      if (!chosen || chosen.provider !== provider || names.includes(chosen.modelName)) continue;
      await agentModelStore.setAgentModel(agentName, { ...chosen, modelName: names[0] });
      moved.push(chosen.modelName);
    }
    if (moved.length === 0) return;
    setMovedNote(t('models_moved', [[...new Set(moved)].join(', '), names[0]]));
    await loadAgentModels();
  };

  /** Brings every saved provider's model list up to date. */
  const refreshSavedModelLists = async (saved: Record<string, ProviderConfig>) => {
    await Promise.all(
      Object.entries(saved).map(async ([provider, config]) => {
        const names = await liveModelNames(provider, config);
        if (!names) return;
        // Only the list is written: the read can take seconds, and the user may have changed the key or removed the service.
        await llmProviderStore.setModelNames(provider, names);
        setProviders(prev => (prev[provider] ? { ...prev, [provider]: { ...prev[provider], modelNames: withModelEdits(names, prev[provider]) } } : prev));
        await moveOffMissingModels(provider);
      }),
    );
    setAvailableModels(await getAvailableModelsCallback());
  };

  /** Reads the saved services; a card with unsaved edits keeps them. */
  const loadProviders = async () => {
    const saved = await llmProviderStore.getAllProviders();
    setProvidersFromStorage(new Set(Object.keys(saved)));
    setProviders(prev => ({ ...saved, ...Object.fromEntries(Object.entries(prev).filter(([id]) => modifiedRef.current.has(id))) }));
    setAvailableModels(await getAvailableModelsCallback());
    return saved;
  };

  const loadAgentModels = async () => {
    for (const agent of Object.values(AgentNameEnum)) {
      const config = await agentModelStore.getAgentModel(agent);
      setSelectedModels(prev => ({ ...prev, [agent]: config ? `${config.provider}>${config.modelName}` : '' }));
      setReasoningEffort(prev => ({ ...prev, [agent]: config?.reasoningEffort }));
      if (config) {
        const { temperature, topP } = config.parameters as { temperature: number; topP: number };
        setModelParameters(prev => ({ ...prev, [agent]: { temperature, topP } }));
      }
    }
  };

  useEffect(() => {
    loadProviders()
      // In the background: the page is usable at once with the saved lists.
      .then(refreshSavedModelLists)
      .catch(error => console.error('Could not load the connected services:', error));
    loadAgentModels().catch(error => console.error('Could not load the chosen models:', error));
    // A service connected in the side panel meanwhile shows when the user comes back to this page.
    const onFocus = () => void Promise.all([loadProviders(), loadAgentModels()]).catch(() => {});
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const loadSpeechToTextModel = async () => {
    const config = await speechToTextModelStore.getSpeechToTextModel();
    setSelectedSpeechToTextModel(config ? `${config.provider}>${config.modelName}` : '');
  };

  useEffect(() => {
    loadSpeechToTextModel().catch(error => console.error('Could not load the voice model:', error));
  }, []);

  useEffect(() => {
    if (newlyAddedProviderRef.current && providers[newlyAddedProviderRef.current]) {
      const providerId = newlyAddedProviderRef.current;
      const config = providers[providerId];

      if (config.type === ProviderTypeEnum.CustomOpenAI) {
        const nameInput = document.getElementById(`${providerId}-name`);
        if (nameInput) nameInput.focus();
      } else {
        const apiKeyInput = document.getElementById(`${providerId}-api-key`);
        if (apiKeyInput) apiKeyInput.focus();
      }
      newlyAddedProviderRef.current = null;
    }
  }, [providers]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (isProviderSelectorOpen && !target.closest('.provider-selector-container')) {
        setIsProviderSelectorOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isProviderSelectorOpen]);

  const getAvailableModelsCallback = useCallback(async () => {
    const models: Array<{ provider: string; providerName: string; model: string }> = [];
    try {
      const storedProviders = await llmProviderStore.getAllProviders();
      for (const [provider, config] of Object.entries(storedProviders)) {
        if (config.type === ProviderTypeEnum.AzureOpenAI) {
          const deploymentNames = config.azureDeploymentNames || [];
          models.push(...deploymentNames.map(deployment => ({
            provider,
            providerName: config.name || provider,
            model: deployment,
          })));
        } else {
          const providerModels = config.modelNames || llmProviderModelNames[provider as keyof typeof llmProviderModelNames] || [];
          models.push(...providerModels.map(model => ({
            provider,
            providerName: config.name || provider,
            model,
          })));
        }
      }
    } catch (error) {
      console.error('Error loading providers for model selection:', error);
    }
    return models;
  }, []);

  /** One edit to a card's form; it is stored by Save. */
  const edit = (provider: string, change: (config: ProviderConfig) => Partial<ProviderConfig>) => {
    setModifiedProviders(prev => new Set(prev).add(provider));
    setNotes(prev => without(prev, provider));
    setProviders(prev => ({ ...prev, [provider]: { ...prev[provider], ...change(prev[provider]) } }));
  };

  const handleApiKeyChange = (provider: string, apiKey: string, baseUrl?: string) =>
    edit(provider, config => ({ apiKey: apiKey.trim(), baseUrl: baseUrl !== undefined ? baseUrl.trim() : config.baseUrl }));
  const handleRegionChange = (provider: string, region: string) => edit(provider, () => ({ region: region.trim() }));
  const handleSecretKeyChange = (provider: string, secretKey: string) => edit(provider, () => ({ bedrockSecretKey: secretKey.trim() }));
  const handleSessionTokenChange = (provider: string, sessionToken: string) => edit(provider, () => ({ bedrockSessionToken: sessionToken.trim() }));
  // Trimmed on save, not here: trimming each keystroke made it impossible to type a space.
  const handleNameChange = (provider: string, name: string) => edit(provider, () => ({ name }));
  const handleAzureApiVersionChange = (provider: string, version: string) => edit(provider, () => ({ azureApiVersion: version.trim() }));

  const toggleApiKeyVisibility = (provider: string) => {
    setVisibleApiKeys(prev => ({ ...prev, [provider]: !prev[provider] }));
  };

  const handleModelsChange = (provider: string, modelsString: string) => {
    setNewModelInputs(prev => ({
      ...prev,
      [provider]: modelsString,
    }));
  };

  /** Azure lists its deployments, every other service its model IDs; both are edited the same way. */
  const listField = (config: Partial<ProviderConfig> | undefined) =>
    config?.type === ProviderTypeEnum.AzureOpenAI ? 'azureDeploymentNames' : 'modelNames';

  const addModel = (provider: string, model: string) => {
    const name = model.trim();
    if (!name) return;
    edit(provider, config => {
      const field = listField(config);
      const current = config[field] ?? [];
      if (current.includes(name)) return {};
      if (field === 'azureDeploymentNames') return { azureDeploymentNames: [...current, name] };
      return {
        modelNames: [name, ...current],
        addedModels: [...(config.addedModels ?? []), name],
        hiddenModels: config.hiddenModels?.filter(hidden => hidden !== name),
      };
    });
    setNewModelInputs(prev => ({ ...prev, [provider]: '' }));
  };

  const removeModel = (provider: string, model: string) =>
    edit(provider, config => {
      const field = listField(config);
      const left = (config[field] ?? []).filter(name => name !== model);
      if (field === 'azureDeploymentNames') return { azureDeploymentNames: left };
      // Remembered, or the next refresh from the service would bring it back.
      return { modelNames: left, addedModels: config.addedModels?.filter(name => name !== model), hiddenModels: [...(config.hiddenModels ?? []), model] };
    });

  /** Whether everything this kind of service needs is filled in. */
  const canSave = (provider: string): boolean => {
    const config = providers[provider];
    const key = Boolean(config?.apiKey?.trim());
    const url = Boolean(config?.baseUrl?.trim());
    switch (config?.type) {
      case ProviderTypeEnum.CustomOpenAI:
      case ProviderTypeEnum.Ollama:
        return url;
      case ProviderTypeEnum.AzureOpenAI:
        return key && url && Boolean(config.azureDeploymentNames?.length) && Boolean(config.azureApiVersion?.trim());
      case ProviderTypeEnum.OpenRouter:
      case ProviderTypeEnum.Llama:
        return key && url;
      case ProviderTypeEnum.Bedrock:
        return key && Boolean(config.region?.trim()) && Boolean(config.bedrockSecretKey?.trim());
      default:
        return key;
    }
  };

  const setNote = (provider: string, note: ProviderNote) => setNotes(prev => ({ ...prev, [provider]: note }));

  /** Checks a saved service again without changing anything. */
  const handleTest = async (provider: string) => {
    const config = providers[provider];
    setNote(provider, { tone: 'busy', text: t('models_check_busyNow') });
    setNote(provider, checkNote(await checkProvider(config.type, config), config.name || provider, config.type));
  };

  /**
   * Checks the key with the service, then saves it and gives each role without a model one. A key the service refuses is
   * not saved unless the user says so (`force`): it used to be stored without a word, and every task then failed.
   */
  const handleSave = async (provider: string, force = false) => {
    const form = providers[provider];
    const name = form.name?.trim() || getDefaultDisplayNameFromProviderId(form.type ?? provider);
    const config: ProviderConfig = { ...form, name, apiKey: form.apiKey ?? '', createdAt: form.createdAt || Date.now() };
    const problem = formProblem(config);
    // Whatever was typed (a project ID, a console address) is kept as the address it stands for.
    if (config.type === ProviderTypeEnum.VertexAI) {
      const { project, location } = googleTarget(config);
      config.baseUrl = project ? `https://aiplatform.googleapis.com/v1/projects/${project}/locations/${location}` : '';
    }
    if (problem) return setNote(provider, { tone: 'err', text: problem });

    setNote(provider, { tone: 'busy', text: t('models_check_busyNow') });
    try {
      const check = await checkProvider(config.type, config);
      const note = checkNote(check, name, config.type);
      if (note.tone === 'err' && !force) return setNote(provider, { ...note, canForce: true });
      // The service's own list, so a new key never starts on a retired model.
      if (check.status === 'ok' && check.models.length > 0) config.modelNames = withModelEdits(recommendedFirst(config.type, check.models), config);

      await llmProviderStore.setProvider(provider, config);
      const saved = (await llmProviderStore.getProvider(provider)) ?? config;
      setProviders(prev => ({ ...prev, [provider]: saved }));
      setProvidersFromStorage(prev => new Set(prev).add(provider));
      setModifiedProviders(prev => new Set([...prev].filter(id => id !== provider)));
      await assignDefaultAgentModels(provider, saved);
      await moveOffMissingModels(provider);
      await loadAgentModels();
      setAvailableModels(await getAvailableModelsCallback());
      setNote(provider, note.tone === 'err' ? { tone: 'ok', text: t('models_check_savedAnyway') } : note);
    } catch (error) {
      console.error('Could not save the service:', error);
      setNote(provider, { tone: 'err', text: getErrorMessage(error) });
    }
  };

  /** Removes a service, or drops a card that was never saved. */
  const handleDelete = async (provider: string) => {
    const isSaved = providersFromStorage.has(provider);
    if (isSaved && !window.confirm(t('models_remove_confirm', [providers[provider]?.name || provider]))) return;
    try {
      if (isSaved) await disconnectProvider(provider);
      setModifiedProviders(prev => new Set([...prev].filter(id => id !== provider)));
      setProviders(prev => without(prev, provider));
      setNotes(prev => without(prev, provider));
      setProvidersFromStorage(prev => new Set([...prev].filter(id => id !== provider)));
      setAvailableModels(await getAvailableModelsCallback());
      await loadAgentModels();
      await loadSpeechToTextModel();
    } catch (error) {
      console.error('Could not remove the service:', error);
      setNote(provider, { tone: 'err', text: getErrorMessage(error) });
    }
  };

  const handleProviderSelection = (type: ProviderTypeEnum) => {
    // A second Azure resource gets its own ID (the background knows the azure_openai_ prefix); reusing the first one's
    // blanked its card, and saving that overwrote its key.
    const another = type === ProviderTypeEnum.AzureOpenAI && Boolean(providers[type]);
    const providerId = type === ProviderTypeEnum.CustomOpenAI ? `custom_${Date.now()}` : another ? `${type}_${Date.now()}` : type;
    newlyAddedProviderRef.current = providerId;
    setProviders(prev => ({
      ...prev,
      [providerId]: {
        ...getDefaultProviderConfig(type),
        type,
        name:
          type === ProviderTypeEnum.CustomOpenAI
            ? ''
            : `${getDefaultDisplayNameFromProviderId(type)}${another ? ` ${Object.values(providers).filter(config => config.type === type).length + 1}` : ''}`,
      },
    }));
    setModifiedProviders(prev => new Set(prev).add(providerId));
    setIsProviderSelectorOpen(false);
  };

  /** Whether the model has a reasoning control (OpenAI effort, Gemini thinking budget), per the capability table. */
  const reasoningEffortSupported = (modelValue: string | undefined): boolean => {
    const [provider, model] = (modelValue ?? '').split('>');
    return !!model && getLlmCapabilities(providers[provider]?.type ?? provider, model).reasoning !== 'none';
  };

  const reasoningSupported = Object.fromEntries(
    Object.values(AgentNameEnum).map(agent => [agent, reasoningEffortSupported(selectedModels[agent])]),
  ) as Record<AgentNameEnum, boolean>;

  const handleModelChange = async (agentName: AgentNameEnum, modelValue: string) => {
    const [provider, model] = modelValue.split('>');
    const newParameters = getDefaultAgentModelParams(provider, agentName);
    setModelParameters(prev => ({ ...prev, [agentName]: newParameters }));
    setSelectedModels(prev => ({ ...prev, [agentName]: modelValue }));

    try {
      if (model) {
        // The same defaults the background uses when no effort is stored: planning thinks more than acting does.
        const [, modelName] = modelValue.split('>');
        const openAIEffort = getLlmCapabilities(providers[provider]?.type ?? provider, modelName).reasoning === 'openai_effort';
        const defaultEffort = agentName === AgentNameEnum.Planner ? 'medium' : openAIEffort ? 'minimal' : 'low';
        const effort = reasoningEffortSupported(modelValue) ? reasoningEffort[agentName] || defaultEffort : undefined;
        setReasoningEffort(prev => ({ ...prev, [agentName]: effort }));

        const parametersToSave = isAnthropicModel(modelValue) ? { temperature: newParameters.temperature } : newParameters;
        await agentModelStore.setAgentModel(agentName, {
          provider,
          modelName: model,
          parameters: parametersToSave,
          reasoningEffort: effort,
        });
      } else {
        await agentModelStore.resetAgentModel(agentName);
      }
    } catch (error) {
      console.error('Error saving agent model:', error);
    }
  };

  const handleReasoningEffortChange = async (agentName: AgentNameEnum, value: 'minimal' | 'low' | 'medium' | 'high') => {
    setReasoningEffort(prev => ({ ...prev, [agentName]: value }));
    if (reasoningEffortSupported(selectedModels[agentName])) {
      try {
        const [provider, modelName] = selectedModels[agentName].split('>');
        if (provider && modelName) {
          await agentModelStore.setAgentModel(agentName, {
            provider,
            modelName,
            parameters: modelParameters[agentName],
            reasoningEffort: value,
          });
        }
      } catch (error) {
        console.error('Error saving reasoning effort:', error);
      }
    }
  };

  const handleParameterChange = async (agentName: AgentNameEnum, paramName: 'temperature' | 'topP', value: number) => {
    const newParameters = { ...modelParameters[agentName], [paramName]: value };
    setModelParameters(prev => ({ ...prev, [agentName]: newParameters }));
    if (selectedModels[agentName]) {
      try {
        const [provider, modelName] = selectedModels[agentName].split('>');
        if (provider && modelName) {
          const parametersToSave = isAnthropicModel(selectedModels[agentName]) ? { temperature: newParameters.temperature } : newParameters;
          await agentModelStore.setAgentModel(agentName, {
            provider,
            modelName,
            parameters: parametersToSave,
            reasoningEffort: reasoningEffortSupported(selectedModels[agentName]) ? reasoningEffort[agentName] : undefined,
          });
        }
      } catch (error) {
        console.error('Error saving agent parameters:', error);
      }
    }
  };

  const handleSpeechToTextModelChange = async (modelValue: string) => {
    setSelectedSpeechToTextModel(modelValue);
    try {
      if (modelValue) {
        const [provider, modelName] = modelValue.split('>');
        await speechToTextModelStore.setSpeechToTextModel({ provider, modelName });
      } else {
        await speechToTextModelStore.resetSpeechToTextModel();
      }
    } catch (error) {
      console.error('Error saving speech-to-text model:', error);
    }
  };

  const getSortedProviders = () => {
    return Object.entries(providers).sort((a, b) => {
      const aInStorage = providersFromStorage.has(a[0]);
      const bInStorage = providersFromStorage.has(b[0]);
      if (aInStorage && !bInStorage) return -1;
      if (!aInStorage && bInStorage) return 1;
      return 0;
    });
  };

  return {
    providers,
    modifiedProviders,
    providersFromStorage,
    selectedModels,
    modelParameters,
    reasoningEffort,
    reasoningSupported,
    newModelInputs,
    isProviderSelectorOpen,
    setIsProviderSelectorOpen,
    notes,
    movedNote,
    handleTest,
    visibleApiKeys,
    availableModels,
    selectedSpeechToTextModel,
    handleApiKeyChange,
    handleAzureApiVersionChange,
    handleRegionChange,
    handleSecretKeyChange,
    handleSessionTokenChange,
    toggleApiKeyVisibility,
    handleNameChange,
    handleModelsChange,
    addModel,
    removeModel,
    canSave,
    handleSave,
    handleDelete,
    handleProviderSelection,
    handleModelChange,
    handleReasoningEffortChange,
    handleParameterChange,
    handleSpeechToTextModelChange,
    getSortedProviders,
  };
};
