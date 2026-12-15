import React from 'react';
import { FiChevronDown } from 'react-icons/fi';
import { t } from '@extension/i18n';
import { AgentNameEnum, isEffortClaude, isOpenAIReasoningModel } from '@extension/storage';
import { isAnthropicModel, getAgentDescription } from './ModelSettingsUtils';

interface AgentCalibrationCardProps {
  agentName: AgentNameEnum;
  isDarkMode: boolean;
  availableModels: Array<{ provider: string; providerName: string; model: string }>;
  selectedModels: Record<AgentNameEnum, string>;
  modelParameters: Record<AgentNameEnum, { temperature: number; topP: number }>;
  reasoningEffort: Record<AgentNameEnum, 'minimal' | 'low' | 'medium' | 'high' | undefined>;
  /** From the capability table: whether the selected model has a reasoning control. */
  reasoningSupported: Record<AgentNameEnum, boolean>;
  handleModelChange: (agentName: AgentNameEnum, value: string) => void;
  handleParameterChange: (agentName: AgentNameEnum, param: 'temperature' | 'topP', value: number) => void;
  handleReasoningEffortChange: (agentName: AgentNameEnum, effort: 'minimal' | 'low' | 'medium' | 'high') => void;
}

const REASONING = [
  ['minimal', () => t('models_reason_minimal')],
  ['low', () => t('models_reason_low')],
  ['medium', () => t('models_reason_medium')],
  ['high', () => t('models_reason_high')],
] as const;

const getFriendlyBedrockName = (modelId: string): string => {
  // Claude 5 and later: "global.anthropic.claude-sonnet-5-5" reads as "Claude Sonnet 5.5".
  const claude = modelId.match(/claude-(opus|sonnet|haiku|fable|mythos)-(\d+)-(\d+)/);
  if (claude) return `Claude ${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}.${claude[3]}`;
  if (modelId.includes('claude-3-5-sonnet-20241022') || modelId.includes('claude-3-5-sonnet-v2')) return 'Anthropic Claude 3.5 Sonnet (v2)';
  if (modelId.includes('claude-3-5-sonnet-20240620') || modelId.includes('claude-3-5-sonnet-v1')) return 'Anthropic Claude 3.5 Sonnet (v1)';
  if (modelId.includes('claude-3-5-haiku')) return 'Anthropic Claude 3.5 Haiku';
  if (modelId.includes('claude-3-opus')) return 'Anthropic Claude 3 Opus';
  if (modelId.includes('claude-3-sonnet')) return 'Anthropic Claude 3 Sonnet';
  if (modelId.includes('claude-3-haiku')) return 'Anthropic Claude 3 Haiku';
  if (modelId.includes('meta.llama3')) return 'Meta Llama 3';
  if (modelId.includes('cohere.command')) return 'Cohere Command';
  return modelId;
};

export const AgentCalibrationCard: React.FC<AgentCalibrationCardProps> = ({
  agentName,
  isDarkMode,
  availableModels,
  selectedModels,
  modelParameters,
  reasoningEffort,
  reasoningSupported,
  handleModelChange,
  handleParameterChange,
  handleReasoningEffortChange,
}) => {
  const isPlanner = agentName === AgentNameEnum.Planner;
  const isFallback = agentName === AgentNameEnum.Fallback;
  const isDark = isDarkMode;

  const currentSelectedValue = selectedModels[agentName] || '';
  const isBedrock = currentSelectedValue.startsWith('bedrock>');
  const bedrockArn = isBedrock ? currentSelectedValue.split('>')[1] : '';

  const model = currentSelectedValue.split('>')[1] ?? '';
  // Reasoning models (OpenAI o-series and GPT-5, Claude 5 and later) refuse sampling parameters, so none is offered.
  const samplingAllowed = Boolean(currentSelectedValue) && !isOpenAIReasoningModel(currentSelectedValue) && !isEffortClaude(model);
  const name = isPlanner ? t('models_role_planner') : isFallback ? t('models_role_fallback') : t('models_role_navigator');
  const panel = 'rounded-xl border p-4 ' + (isDark ? 'border-white/5 bg-black/20' : 'border-slate-200 bg-slate-50');

  return (
    <div className={`flex flex-col rounded-2xl border p-5 ${isDark ? 'border-white/5 bg-white/[0.02]' : 'border-slate-200 bg-white'}`}>
      <div className="mb-4">
        <h3 className="text-[15px] font-semibold">{name}</h3>
        <p className="mt-0.5 text-[13px]" style={{ color: 'var(--wg-text-3)' }}>
          {getAgentDescription(agentName)}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3">
        <label className={`group/field relative block ${panel}`}>
          <span className="mb-1.5 block text-[12px] font-medium" style={{ color: 'var(--wg-text-3)' }}>
            {t('models_field_model')}
          </span>
          <span className="relative block">
            <select
              className={`w-full cursor-pointer appearance-none bg-transparent pr-8 text-sm font-medium outline-none ${isDark ? 'text-white' : 'text-slate-900'}`}
              disabled={availableModels.length === 0}
              value={currentSelectedValue}
              onChange={e => handleModelChange(agentName, e.target.value)}>
              <option value="" className="bg-slate-900">
                {t('models_field_none')}
              </option>
              {availableModels.map(({ provider, providerName, model: id }) => (
                <option key={`${provider}>${id}`} value={`${provider}>${id}`} className="bg-slate-900">
                  {`${providerName} · ${provider === 'bedrock' ? getFriendlyBedrockName(id) : id}`}
                </option>
              ))}
            </select>
            <FiChevronDown className="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 opacity-50" />
          </span>
          {isBedrock && (
            <span className="mt-2 block select-all font-mono text-[11.5px] opacity-60">{bedrockArn}</span>
          )}
        </label>

        {samplingAllowed && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 min-[1700px]:grid-cols-1">
            <label className={`block ${panel}`}>
              <span className="mb-2 flex items-center justify-between text-[12px] font-medium" style={{ color: 'var(--wg-text-3)' }}>
                {t('models_field_temperature')}
                <span className="wg-num" style={{ color: 'var(--wg-primary-ink)' }}>
                  {modelParameters[agentName].temperature.toFixed(2)}
                </span>
              </span>
              <input
                type="range"
                min="0"
                max="2"
                step="0.01"
                value={modelParameters[agentName].temperature}
                style={{ '--v': modelParameters[agentName].temperature / 2 } as React.CSSProperties}
                onChange={e => handleParameterChange(agentName, 'temperature', parseFloat(e.target.value))}
              />
            </label>
            {!isAnthropicModel(currentSelectedValue) && (
              <label className={`block ${panel}`}>
                <span className="mb-2 flex items-center justify-between text-[12px] font-medium" style={{ color: 'var(--wg-text-3)' }}>
                  {t('models_field_topP')}
                  <span className="wg-num" style={{ color: 'var(--wg-primary-ink)' }}>
                    {modelParameters[agentName].topP.toFixed(2)}
                  </span>
                </span>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={modelParameters[agentName].topP}
                  style={{ '--v': modelParameters[agentName].topP } as React.CSSProperties}
                  onChange={e => handleParameterChange(agentName, 'topP', parseFloat(e.target.value))}
                />
              </label>
            )}
          </div>
        )}

        {reasoningSupported[agentName] && (
          <div className={panel}>
            <span className="mb-2 block text-[12px] font-medium" style={{ color: 'var(--wg-text-3)' }}>
              {t('models_field_reasoning')}
            </span>
            <div className="wg-seg" role="radiogroup" aria-label={`${name}: ${t('models_field_reasoning')}`}>
              {REASONING.map(([level, label]) => (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={(reasoningEffort[agentName] || 'low') === level}
                  onClick={() => handleReasoningEffortChange(agentName, level)}>
                  {label()}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
