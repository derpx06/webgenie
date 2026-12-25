import { t } from '@extension/i18n';
import React from 'react';
import { FiCpu, FiShield, FiPlus } from 'react-icons/fi';
import { AgentNameEnum } from '@extension/storage';
import { useModelSettings } from './model-settings/useModelSettings';
import { AgentCalibrationCard } from './model-settings/AgentCalibrationCard';
import { ProviderSelector } from './model-settings/ProviderSelector';
import { ProviderCard } from './model-settings/ProviderCard';
import { VocalIntelligenceCard } from './model-settings/VocalIntelligenceCard';

import { DashboardSection } from './shared/DashboardSection';

interface ModelSettingsProps {
  isDarkMode?: boolean;
}

export const ModelSettings = ({ isDarkMode = false }: ModelSettingsProps) => {
  const {
    isProviderSelectorOpen,
    setIsProviderSelectorOpen,
    providersFromStorage,
    modifiedProviders,
    handleProviderSelection,
    getSortedProviders,
    visibleApiKeys,
    newModelInputs,
    canSave,
    notes,
    movedNote,
    handleTest,
    handleDelete,
    handleSave,
    handleNameChange,
    handleApiKeyChange,
    handleAzureApiVersionChange,
    handleRegionChange,
    handleSecretKeyChange,
    handleSessionTokenChange,
    toggleApiKeyVisibility,
    removeModel,
    addModel,
    handleModelsChange,
    availableModels,
    selectedModels,
    modelParameters,
    reasoningEffort,
    reasoningSupported,
    handleModelChange,
    handleParameterChange,
    handleReasoningEffortChange,
    selectedSpeechToTextModel,
    handleSpeechToTextModelChange,
    providers,
  } = useModelSettings(isDarkMode);

  return (
    <div
      className={`animate-in fade-in slide-in-from-bottom-4 flex flex-col gap-6 duration-700 ${isDarkMode ? 'text-white' : 'text-slate-900'}`}>
      {/* First connect a service, then give each job a model. */}
      <DashboardSection
        id="services"
        title={t('models_services_title')}
        subtitle={t('models_services_sub')}
        action={
          <div className="provider-selector-container relative shrink-0">
            <button
              type="button"
              onClick={() => setIsProviderSelectorOpen(!isProviderSelectorOpen)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-indigo-500 px-3 text-[13px] font-semibold text-slate-950 transition hover:bg-indigo-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
              aria-expanded={isProviderSelectorOpen}>
              <FiPlus size={16} strokeWidth={2.5} />
              {t('models_services_add')}
            </button>
            <ProviderSelector
              isDarkMode={isDarkMode}
              isProviderSelectorOpen={isProviderSelectorOpen}
              setIsProviderSelectorOpen={setIsProviderSelectorOpen}
              providersFromStorage={providersFromStorage}
              modifiedProviders={modifiedProviders}
              handleProviderSelection={handleProviderSelection}
            />
          </div>
        }
        icon={<FiCpu size={20} />}
        isDarkMode={isDarkMode}
        colorTheme="slate"
        isOverflowVisible={true}
        contentClassName="grid grid-flow-row-dense grid-cols-1 gap-3 p-4 md:grid-cols-2">
        {getSortedProviders().length === 0 ? (
          <div className="p-10 text-center md:col-span-2">
            <div className="mb-4 inline-flex size-12 items-center justify-center rounded-full bg-indigo-500/10 text-indigo-500">
              <FiCpu size={20} />
            </div>
            <h3 className="mb-1 text-base font-semibold">{t('models_services_empty')}</h3>
            <p className="mx-auto max-w-sm text-balance text-[13px]" style={{ color: 'var(--wg-text-3)' }}>
              {t('models_services_emptySub')}
            </p>
          </div>
        ) : (
          getSortedProviders().map(([providerId, providerConfig]) => (
            <ProviderCard
              key={providerId}
              providerId={providerId}
              providerConfig={providerConfig}
              isDarkMode={isDarkMode}
              isInStorage={providersFromStorage.has(providerId)}
              isModified={modifiedProviders.has(providerId)}
              visibleApiKeys={visibleApiKeys}
              newModelInputs={newModelInputs}
              canSave={canSave(providerId)}
              note={notes[providerId]}
              handleTest={handleTest}
              handleDelete={handleDelete}
              handleSave={handleSave}
              handleNameChange={handleNameChange}
              handleApiKeyChange={handleApiKeyChange}
              handleAzureApiVersionChange={handleAzureApiVersionChange}
              handleRegionChange={handleRegionChange}
              handleSecretKeyChange={handleSecretKeyChange}
              handleSessionTokenChange={handleSessionTokenChange}
              toggleApiKeyVisibility={toggleApiKeyVisibility}
              removeModel={removeModel}
              addModel={addModel}
              handleModelsChange={handleModelsChange}
            />
          ))
        )}
      </DashboardSection>

      {movedNote && (
        <p role="status" className="rounded-xl border px-4 py-3 text-[13px]" style={{ borderColor: 'var(--wg-primary-line)', background: 'var(--wg-primary-soft)' }}>
          {movedNote}
        </p>
      )}

      <DashboardSection
        id="roles"
        title={t('models_roles_title')}
        subtitle={t('models_roles_sub')}
        icon={<FiShield size={20} />}
        isDarkMode={isDarkMode}
        colorTheme="indigo"
        contentClassName="grid grid-cols-1 gap-4 p-5 min-[1700px]:grid-cols-3">
        <AgentCalibrationCard
          agentName={AgentNameEnum.Planner}
          isDarkMode={isDarkMode}
          availableModels={availableModels}
          selectedModels={selectedModels}
          modelParameters={modelParameters}
          reasoningEffort={reasoningEffort}
          reasoningSupported={reasoningSupported}
          handleModelChange={handleModelChange}
          handleParameterChange={handleParameterChange}
          handleReasoningEffortChange={handleReasoningEffortChange}
        />
        <AgentCalibrationCard
          agentName={AgentNameEnum.Navigator}
          isDarkMode={isDarkMode}
          availableModels={availableModels}
          selectedModels={selectedModels}
          modelParameters={modelParameters}
          reasoningEffort={reasoningEffort}
          reasoningSupported={reasoningSupported}
          handleModelChange={handleModelChange}
          handleParameterChange={handleParameterChange}
          handleReasoningEffortChange={handleReasoningEffortChange}
        />
        <AgentCalibrationCard
          agentName={AgentNameEnum.Fallback}
          isDarkMode={isDarkMode}
          availableModels={availableModels}
          selectedModels={selectedModels}
          modelParameters={modelParameters}
          reasoningEffort={reasoningEffort}
          reasoningSupported={reasoningSupported}
          handleModelChange={handleModelChange}
          handleParameterChange={handleParameterChange}
          handleReasoningEffortChange={handleReasoningEffortChange}
        />
      </DashboardSection>

      <VocalIntelligenceCard
        isDarkMode={isDarkMode}
        selectedSpeechToTextModel={selectedSpeechToTextModel}
        availableModels={availableModels}
        providers={providers}
        handleSpeechToTextModelChange={handleSpeechToTextModelChange}
      />
    </div>
  );
};
