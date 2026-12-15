import { t } from '@extension/i18n';
import React from 'react';
import { FiMic, FiChevronDown } from 'react-icons/fi';
import { ProviderTypeEnum, type ProviderConfig } from '@extension/storage';
import { DashboardSection } from '../shared/DashboardSection';

interface VocalIntelligenceCardProps {
  isDarkMode: boolean;
  selectedSpeechToTextModel: string;
  availableModels: Array<{ provider: string; providerName: string; model: string }>;
  providers: Record<string, ProviderConfig>;
  handleSpeechToTextModelChange: (value: string) => void;
}

export const VocalIntelligenceCard: React.FC<VocalIntelligenceCardProps> = ({
  isDarkMode,
  selectedSpeechToTextModel,
  availableModels,
  providers,
  handleSpeechToTextModelChange,
}) => {
  return (
    <DashboardSection
      id="voice"
      title={t('models_voice_title')}
      subtitle={t('models_voice_sub')}
      icon={<FiMic size={20} />}
      isDarkMode={isDarkMode}
      colorTheme="slate"
      contentClassName="px-5 py-4"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="shrink-0 text-[13px] font-medium" style={{ color: 'var(--wg-text-3)' }}>{t('models_voice_model')}</div>
        <div className="group/sel relative w-full sm:max-w-md">
          <select
            className={`w-full cursor-pointer appearance-none rounded-xl border px-4 py-3 ${isDarkMode ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-slate-50'} text-sm font-semibold outline-none transition-all focus:ring-2 focus:ring-indigo-500/40 ${isDarkMode ? 'text-white' : 'text-slate-900'
              }`}
            value={selectedSpeechToTextModel}
            onChange={e => handleSpeechToTextModelChange(e.target.value)}
          >
            <option value="" className="bg-slate-900">{t('models_voice_off')}</option>
            {availableModels
              .filter(({ provider }) => providers[provider]?.type === ProviderTypeEnum.Gemini || providers[provider]?.type === ProviderTypeEnum.VertexAI)
              .map(({ provider, providerName, model }) => (
                <option key={`${provider}>${model}`} value={`${provider}>${model}`} className="bg-slate-900">
                  {`${providerName} · ${model}`}
                </option>
              ))}
          </select>
          <FiChevronDown className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 opacity-40 transition-opacity group-hover/sel:opacity-100" />
        </div>
      </div>
    </DashboardSection>
  );
};
