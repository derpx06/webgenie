import { t } from '@extension/i18n';
import React from 'react';
import { FiMic } from 'react-icons/fi';
import { getLlmCapabilities, type ProviderConfig } from '@extension/storage';
import { ModelSelect } from './ModelSelect';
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
        <div className={`w-full rounded-xl border px-4 py-2 sm:max-w-md ${isDarkMode ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-slate-50'}`}>
          <ModelSelect
            label={`${t('models_voice_title')}: ${t('models_voice_model')}`}
            emptyLabel={t('models_voice_off')}
            value={selectedSpeechToTextModel}
            models={availableModels.filter(({ provider, model }) => getLlmCapabilities(providers[provider]?.type, model).audioInput)}
            onChange={handleSpeechToTextModelChange}
          />
        </div>
      </div>
    </DashboardSection>
  );
};
