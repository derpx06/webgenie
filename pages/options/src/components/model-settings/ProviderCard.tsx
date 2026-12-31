import { t } from '@extension/i18n';
import React, { useState } from 'react';
import { FiEyeOff, FiEye, FiX, FiChevronDown, FiChevronUp } from 'react-icons/fi';
import { ProviderTypeEnum, type ProviderConfig, PROVIDER_KEY_PAGES } from '@extension/storage';
import type { ProviderNote } from './useModelSettings';

interface ProviderCardProps {
  providerId: string;
  providerConfig: ProviderConfig;
  isDarkMode: boolean;
  isInStorage: boolean;
  isModified: boolean;
  visibleApiKeys: Record<string, boolean>;
  newModelInputs: Record<string, string>;
  note?: ProviderNote;
  canSave: boolean;
  handleDelete: (provider: string) => void;
  handleSave: (provider: string, force?: boolean) => void;
  handleTest: (provider: string) => void;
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

const KEY_PAGES = PROVIDER_KEY_PAGES;
const MODELS_SHOWN = 12;

/** Services that need an endpoint, with an example of one. */
const ENDPOINTS: Partial<Record<string, string>> = {
  [ProviderTypeEnum.CustomOpenAI]: 'https://api.example.com/v1',
  [ProviderTypeEnum.Ollama]: 'http://localhost:11434',
  [ProviderTypeEnum.AzureOpenAI]: 'https://YOUR-RESOURCE.openai.azure.com',
  [ProviderTypeEnum.OpenRouter]: 'https://openrouter.ai/api/v1',
  [ProviderTypeEnum.VertexAI]: 'my-project-id',
  [ProviderTypeEnum.Llama]: 'https://api.meta.ai/v1',
};

const FieldTitle = ({ label, hint }: { label: string; hint?: React.ReactNode }) => (
  <span className="mb-1.5 flex items-baseline justify-between gap-3 text-[12px] font-medium" style={{ color: 'var(--wg-text-3)' }}>
    {label}
    {hint && <span className="text-[12px] font-normal">{hint}</span>}
  </span>
);

const Field = ({ children, ...title }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) => (
  <label className="block">
    <FieldTitle {...title} />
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
  note,
  canSave,
  handleDelete,
  handleSave,
  handleTest,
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
  const busy = note?.tone === 'busy';
  const needsSave = !isInStorage || isModified;
  const type = (providerConfig.type ?? providerId) as ProviderTypeEnum;
  const input = `w-full rounded-lg border px-3 py-2.5 text-[13.5px] outline-none transition-colors focus:border-indigo-500/60 focus:ring-2 focus:ring-indigo-500/20 ${isDark ? 'border-white/10 bg-black/20 text-white placeholder:text-white/30' : 'border-slate-200 bg-white text-slate-900 placeholder:text-slate-400'}`;
  const models =
    type === ProviderTypeEnum.AzureOpenAI
      ? providerConfig.azureDeploymentNames || []
      : providerConfig.modelNames || [];
  // Some services list hundreds; the first ones are the recommended and the typed-in.
  const [showAll, setShowAll] = useState(false);
  const shownModels = showAll ? models : models.slice(0, MODELS_SHOWN);
  // A service just added opens with its key field showing; saved ones stay folded.
  const [isExpanded, setIsExpanded] = useState(!isInStorage);

  return (
    <div
      className={`rounded-xl border transition-colors duration-200 ${isExpanded ? 'md:col-span-2' : ''} ${isDark ? 'border-white/5 bg-black/20 hover:border-white/10' : 'border-slate-200 bg-slate-50 hover:border-slate-300'}`}>
      {/* Header section (always visible). The title opens the card; the buttons sit beside it, not inside it. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={`${providerId}-settings`}
          onClick={() => setIsExpanded(!isExpanded)}
          className="flex min-h-8 min-w-32 flex-1 items-center gap-2.5 rounded-lg text-left">
          {isExpanded ? <FiChevronUp size={16} className="shrink-0 opacity-50" /> : <FiChevronDown size={16} className="shrink-0 opacity-50" />}
          <span className={`truncate text-sm font-semibold ${isDark ? 'text-white' : 'text-slate-900'}`}>{providerConfig.name || t('models_service_unnamed')}</span>
          {needsSave && (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11.5px] font-medium ${isDark ? 'bg-amber-500/10 text-amber-400' : 'bg-amber-100 text-amber-800'}`}>
              {t('models_service_unsaved')}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => handleDelete(providerId)}
            className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-colors hover:bg-red-500/10 disabled:opacity-30 ${isDark ? 'text-red-400' : 'text-red-600'}`}>
            {t('models_field_remove')}
          </button>
          {needsSave ? (
            <button
              type="button"
              disabled={busy || !canSave}
              onClick={() => handleSave(providerId)}
              className="rounded-lg bg-indigo-500 px-3 py-1.5 text-[12px] font-semibold text-[color:var(--wg-on-primary)] transition-colors hover:bg-indigo-400 disabled:opacity-30">
              {t('options_models_providers_btnSave')}
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={() => handleTest(providerId)} className="wg-btn-soft">
              {t('models_service_test')}
            </button>
          )}
        </div>
      </div>

      {/* What the last save or test came to. Always in the page, so a screen reader announces the change. */}
      <div role="status" className={note ? 'flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-3 text-[13px] leading-relaxed' : ''}>
        {note && (
          <>
            <span className="min-w-0" style={{ color: note.tone === 'err' ? 'var(--wg-err)' : note.tone === 'ok' ? 'var(--wg-ok)' : 'var(--wg-text-3)' }}>
              {note.text}
            </span>
            {note.canForce && (
              <button type="button" className="underline underline-offset-2" onClick={() => handleSave(providerId, true)}>
                {t('connect_saveAnyway')}
              </button>
            )}
          </>
        )}
      </div>

      {/* Expanded content */}
      {isExpanded && (
        // Enter in any field saves; not a <form>, or Chrome offers to keep the API key as a password.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <fieldset
          id={`${providerId}-settings`}
          disabled={busy}
          className="grid min-w-0 grid-cols-1 gap-4 border-t p-4 md:grid-cols-2"
          style={{ borderColor: 'var(--wg-border)' }}
          onKeyDown={event => {
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.defaultPrevented && needsSave && canSave) handleSave(providerId);
          }}>
          {type === ProviderTypeEnum.CustomOpenAI && (
            <Field label={t('models_field_name')}>
              <input
                type="text"
                id={`${providerId}-name`}
                className={input}
                placeholder={t('models_field_namePlaceholder')}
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
              placeholder={type === ProviderTypeEnum.Ollama ? t('models_field_keyOptional') : type === ProviderTypeEnum.VertexAI ? t('models_field_vertexKey') : ''}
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
            <Field label={type === ProviderTypeEnum.VertexAI ? t('models_field_vertexProject') : t('models_field_endpoint')}>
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
            {/* Not a <label>: a click on one goes to the first control inside, which here is a model's remove button. */}
            <div role="group" aria-label={type === ProviderTypeEnum.AzureOpenAI ? t('models_field_deployments') : t('models_field_models')}>
              <FieldTitle
                label={type === ProviderTypeEnum.AzureOpenAI ? t('models_field_deployments') : t('models_field_models')}
                hint={type === ProviderTypeEnum.AzureOpenAI ? undefined : t('models_field_modelsHint')}
              />
              <div
                className={`flex min-h-[44px] flex-wrap items-center gap-1.5 rounded-lg border p-2 focus-within:border-indigo-500/60 focus-within:ring-2 focus-within:ring-indigo-500/20 ${isDark ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white'}`}>
                {shownModels.map(model => (
                  <span
                    key={model}
                    className={`flex items-center gap-1 rounded-md py-0.5 pl-2.5 pr-0.5 font-mono text-[12px] ${isDark ? 'bg-white/[0.06] text-slate-200' : 'bg-slate-100 text-slate-800'}`}>
                    {model}
                    <button
                      type="button"
                      aria-label={`${t('models_field_remove')} ${model}`}
                      onClick={() => removeModel(providerId, model)}
                      className="flex size-6 items-center justify-center rounded opacity-60 hover:bg-red-500/15 hover:text-red-500 hover:opacity-100">
                      <FiX size={12} />
                    </button>
                  </span>
                ))}
                <input
                  type="text"
                  className={`min-h-7 min-w-48 flex-1 bg-transparent px-1.5 text-[13px] outline-none ${isDark ? 'text-white placeholder:text-white/30' : 'text-slate-900 placeholder:text-slate-400'}`}
                  placeholder={
                    type === ProviderTypeEnum.AzureOpenAI ? t('models_field_addDeployment') : t('models_field_addModel')
                  }
                  value={newModelInputs[providerId] || ''}
                  aria-label={type === ProviderTypeEnum.AzureOpenAI ? t('models_field_addDeployment') : t('models_field_addModel')}
                  onChange={e => handleModelsChange(providerId, e.target.value)}
                  // Leaving the field adds what was typed, so a name is not lost for want of Enter.
                  onBlur={() => addModel(providerId, newModelInputs[providerId] || '')}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addModel(providerId, (newModelInputs[providerId] || '').trim());
                    }
                  }}
                />
              </div>
            </div>
            {models.length > MODELS_SHOWN && (
              <button type="button" aria-expanded={showAll} className="wg-meta mt-2 underline underline-offset-2" onClick={() => setShowAll(!showAll)}>
                {showAll ? t('models_field_showFewer') : t('models_field_showAll', [String(models.length)])}
              </button>
            )}
          </div>
        </fieldset>
      )}
    </div>
  );
};
