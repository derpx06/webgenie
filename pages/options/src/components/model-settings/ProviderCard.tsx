import { t } from '@extension/i18n';
import React, { useState } from 'react';
import { FiEyeOff, FiEye, FiX, FiChevronDown, FiChevronUp } from 'react-icons/fi';
import { ProviderTypeEnum, type ProviderConfig, llmProviderModelNames } from '@extension/storage';

interface ProviderCardProps {
  providerId: string;
  providerConfig: ProviderConfig;
  isDarkMode: boolean;
  isInStorage: boolean;
  isModified: boolean;
  visibleApiKeys: Record<string, boolean>;
  newModelInputs: Record<string, string>;
  getButtonProps: (provider: string) => { variant: string; children: string; disabled: boolean };
  handleDelete: (provider: string) => void;
  handleSave: (provider: string) => void;
  handleNameChange: (provider: string, name: string) => void;
  handleApiKeyChange: (provider: string, apiKey: string, baseUrl?: string) => void;
  handleAzureApiVersionChange: (provider: string, version: string) => void;
  handleRegionChange: (provider: string, region: string) => void;
  handleSecretKeyChange: (provider: string, secretKey: string) => void;
  handleSessionTokenChange: (provider: string, sessionToken: string) => void;
  toggleApiKeyVisibility: (provider: string) => void;
  removeModel: (provider: string, model: string) => void;
  addModel: (provider: string, model: string) => void;
  handleModelsChange: (provider: string, value: string) => void;
}

/** Where each service hands out keys, for the link beside the key field. */
const KEY_PAGES: Partial<Record<string, string>> = {
  [ProviderTypeEnum.OpenAI]: 'https://platform.openai.com/api-keys',
  [ProviderTypeEnum.Anthropic]: 'https://console.anthropic.com/settings/keys',
  [ProviderTypeEnum.Gemini]: 'https://aistudio.google.com/apikey',
  [ProviderTypeEnum.DeepSeek]: 'https://platform.deepseek.com/api_keys',
  [ProviderTypeEnum.Grok]: 'https://console.x.ai',
  [ProviderTypeEnum.Groq]: 'https://console.groq.com/keys',
  [ProviderTypeEnum.Cerebras]: 'https://cloud.cerebras.ai',
  [ProviderTypeEnum.OpenRouter]: 'https://openrouter.ai/keys',
  [ProviderTypeEnum.Llama]: 'https://llama.developer.meta.com',
};

/** Services that need an endpoint, with an example of one. */
const ENDPOINTS: Partial<Record<string, string>> = {
  [ProviderTypeEnum.CustomOpenAI]: 'https://api.example.com/v1',
  [ProviderTypeEnum.Ollama]: 'http://localhost:11434',
  [ProviderTypeEnum.AzureOpenAI]: 'https://YOUR-RESOURCE.openai.azure.com',
  [ProviderTypeEnum.OpenRouter]: 'https://openrouter.ai/api/v1',
  [ProviderTypeEnum.VertexAI]: 'https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global',
  [ProviderTypeEnum.Llama]: 'https://api.llama.com/compat/v1',
};

const Field = ({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) => (
  <label className="block">
    <span
      className="mb-1.5 flex items-baseline justify-between gap-3 text-[12px] font-medium"
      style={{ color: 'var(--wg-text-3)' }}>
      {label}
      {hint && <span className="text-[12px] font-normal">{hint}</span>}
    </span>
    {children}
  </label>
);

/** A secret field with a show/hide button. Module level, so typing does not remount it and drop focus. */
const Secret = ({
  id,
  value,
  visible,
  onToggle,
  onChange,
  inputClass,
  placeholder = '',
}: {
  id?: string;
  value: string;
  visible: boolean;
  onToggle: () => void;
  onChange: (v: string) => void;
  inputClass: string;
  placeholder?: string;
}) => (
  <span className="relative block">
    <input
      type={visible ? 'text' : 'password'}
      id={id}
      className={`${inputClass} pr-10 font-mono text-[12.5px]`}
      placeholder={placeholder}
      value={value}
      onChange={e => onChange(e.target.value)}
      autoComplete="off"
      spellCheck={false}
    />
    <button
      type="button"
      aria-label={visible ? t('models_field_hide') : t('models_field_show')}
      onClick={onToggle}
      className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded opacity-50 hover:opacity-100">
      {visible ? <FiEyeOff size={14} /> : <FiEye size={14} />}
    </button>
  </span>
);

export const ProviderCard: React.FC<ProviderCardProps> = ({
  providerId,
  providerConfig,
  isDarkMode,
  isInStorage,
  isModified,
  visibleApiKeys,
  newModelInputs,
  getButtonProps,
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
}) => {
  const isDark = isDarkMode;
  const buttonProps = getButtonProps(providerId);
  const type = (providerConfig.type ?? providerId) as ProviderTypeEnum;
  const input = `w-full rounded-lg border px-3 py-2.5 text-[13.5px] outline-none transition-colors focus:border-indigo-500/60 focus:ring-2 focus:ring-indigo-500/20 ${isDark ? 'border-white/10 bg-black/20 text-white placeholder:text-white/30' : 'border-slate-200 bg-white text-slate-900 placeholder:text-slate-400'}`;
  const models =
    type === ProviderTypeEnum.AzureOpenAI
      ? providerConfig.azureDeploymentNames || []
      : providerConfig.modelNames || llmProviderModelNames[providerId as keyof typeof llmProviderModelNames] || [];
  // A service just added opens with its key field showing; saved ones stay folded.
  const [isExpanded, setIsExpanded] = useState(!isInStorage);

  return (
    <div
      className={`rounded-xl border transition-colors duration-200 ${isExpanded ? 'md:col-span-2' : ''} ${isDark ? 'border-white/5 bg-black/20 hover:border-white/10' : 'border-slate-200 bg-slate-50 hover:border-slate-300'}`}>
      {/* Header section (always visible) */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        aria-label={`Toggle ${providerConfig.name || providerId} settings`}
        onClick={() => setIsExpanded(!isExpanded)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setIsExpanded(!isExpanded);
          }
        }}
        className="flex cursor-pointer select-none items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          {!isInStorage && (
            <div
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11.5px] font-medium ${isDark ? 'bg-amber-500/10 text-amber-400' : 'bg-amber-100 text-amber-700'}`}>
              {t('models_service_unsaved')}
            </div>
          )}
          <h3
            className={`truncate font-sans text-sm font-semibold tracking-normal ${isDark ? 'text-white' : 'text-slate-900'}`}>
            {providerConfig.name || providerId}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            className={`flex items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-all duration-300 active:scale-95 disabled:opacity-30 ${
              buttonProps.variant === 'danger'
                ? 'bg-transparent text-red-400/80 hover:bg-red-500/10 hover:text-red-500'
                : 'bg-indigo-500 text-slate-950 hover:bg-indigo-400'
            }`}
            disabled={buttonProps.disabled}
            onClick={event => {
              event.stopPropagation();
              isInStorage && !isModified ? handleDelete(providerId) : handleSave(providerId);
            }}>
            {buttonProps.children}
          </button>
          <button
            onClick={event => {
              event.stopPropagation();
              setIsExpanded(!isExpanded);
            }}
            aria-label={isExpanded ? 'Collapse' : 'Expand'}
            className={`flex size-8 items-center justify-center rounded-lg text-slate-400 transition-colors ${isDark ? 'hover:bg-white/5 hover:text-white' : 'hover:bg-slate-200 hover:text-slate-900'}`}>
            {isExpanded ? <FiChevronUp size={16} /> : <FiChevronDown size={16} />}
          </button>
        </div>
      </div>

      {/* Expanded content */}
      {isExpanded && (
        <div className="grid grid-cols-1 gap-4 border-t p-4 md:grid-cols-2" style={{ borderColor: 'var(--wg-border)' }}>
          {type === ProviderTypeEnum.CustomOpenAI && (
            <Field label={t('models_field_name')}>
              <input
                type="text"
                id={`${providerId}-name`}
                className={input}
                placeholder="My server"
                value={providerConfig.name || ''}
                onChange={e => handleNameChange(providerId, e.target.value)}
              />
            </Field>
          )}

          <Field
            label={type === ProviderTypeEnum.Bedrock ? t('models_field_accessKeyId') : t('models_field_apiKey')}
            hint={
              KEY_PAGES[type] ? (
                <a
                  href={KEY_PAGES[type]}
                  target="_blank"
                  rel="noreferrer"
                  className="underline-offset-2 hover:underline"
                  style={{ color: 'var(--wg-primary-ink)' }}>
                  {t('models_field_getKey')}
                </a>
              ) : undefined
            }>
            <Secret
              inputClass={input}
              id={`${providerId}-api-key`}
              value={providerConfig.apiKey || ''}
              visible={!!visibleApiKeys[providerId]}
              onToggle={() => toggleApiKeyVisibility(providerId)}
              onChange={v => handleApiKeyChange(providerId, v, providerConfig.baseUrl)}
              placeholder={type === ProviderTypeEnum.Ollama ? t('models_field_keyOptional') : ''}
            />
          </Field>

          {type === ProviderTypeEnum.Bedrock && (
            <>
              <Field label={t('models_field_secret')}>
                <Secret
                  inputClass={input}
                  value={providerConfig.bedrockSecretKey || ''}
                  visible={!!visibleApiKeys[`${providerId}-secret`]}
                  onToggle={() => toggleApiKeyVisibility(`${providerId}-secret`)}
                  onChange={v => handleSecretKeyChange(providerId, v)}
                />
              </Field>
              <Field label={t('models_field_region')}>
                <input
                  type="text"
                  className={input}
                  placeholder="us-east-1"
                  value={providerConfig.region || ''}
                  onChange={e => handleRegionChange(providerId, e.target.value)}
                />
              </Field>
              <Field label={t('models_field_session')}>
                <Secret
                  inputClass={input}
                  value={providerConfig.bedrockSessionToken || ''}
                  visible={!!visibleApiKeys[`${providerId}-session`]}
                  onToggle={() => toggleApiKeyVisibility(`${providerId}-session`)}
                  onChange={v => handleSessionTokenChange(providerId, v)}
                />
              </Field>
            </>
          )}

          {ENDPOINTS[type] !== undefined && (
            <Field label={t('models_field_endpoint')}>
              <input
                type="text"
                className={`${input} font-mono text-[12.5px]`}
                placeholder={ENDPOINTS[type]}
                value={providerConfig.baseUrl || ''}
                onChange={e => handleApiKeyChange(providerId, providerConfig.apiKey || '', e.target.value)}
              />
            </Field>
          )}

          {type === ProviderTypeEnum.AzureOpenAI && (
            <Field label={t('models_field_apiVersion')}>
              <input
                type="text"
                className={`${input} font-mono text-[12.5px]`}
                placeholder="2025-04-01-preview"
                value={providerConfig.azureApiVersion || ''}
                onChange={e => handleAzureApiVersionChange(providerId, e.target.value)}
              />
            </Field>
          )}

          <div className="md:col-span-2">
            <Field
              label={type === ProviderTypeEnum.AzureOpenAI ? t('models_field_deployments') : t('models_field_models')}
              hint={type === ProviderTypeEnum.AzureOpenAI ? undefined : t('models_field_modelsHint')}>
              <div
                className={`flex min-h-[44px] flex-wrap items-center gap-1.5 rounded-lg border p-2 focus-within:border-indigo-500/60 focus-within:ring-2 focus-within:ring-indigo-500/20 ${isDark ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white'}`}>
                {models.map(model => (
                  <span
                    key={model}
                    className={`flex items-center gap-1 rounded-md py-1 pl-2.5 pr-1 font-mono text-[12px] ${isDark ? 'bg-white/[0.06] text-slate-200' : 'bg-slate-100 text-slate-800'}`}>
                    {model}
                    <button
                      type="button"
                      aria-label={`${t('models_field_remove')} ${model}`}
                      onClick={() => removeModel(providerId, model)}
                      className="flex size-5 items-center justify-center rounded opacity-50 hover:bg-red-500/15 hover:text-red-500 hover:opacity-100">
                      <FiX size={12} />
                    </button>
                  </span>
                ))}
                <input
                  type="text"
                  className={`min-w-48 flex-1 bg-transparent px-1.5 text-[13px] outline-none ${isDark ? 'text-white placeholder:text-white/30' : 'text-slate-900 placeholder:text-slate-400'}`}
                  placeholder={
                    type === ProviderTypeEnum.AzureOpenAI ? t('models_field_addDeployment') : t('models_field_addModel')
                  }
                  value={newModelInputs[providerId] || ''}
                  onChange={e => handleModelsChange(providerId, e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addModel(providerId, (newModelInputs[providerId] || '').trim());
                    }
                  }}
                />
              </div>
            </Field>
          </div>
        </div>
      )}
    </div>
  );
};
