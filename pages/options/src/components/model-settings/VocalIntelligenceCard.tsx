import { t } from '@extension/i18n';
import React from 'react';
import { getLlmCapabilities, type ProviderConfig } from '@extension/storage';
import { ModelSelect } from './ModelSelect';
import { DashboardSection } from '../shared/DashboardSection';

interface VocalIntelligenceCardProps {
  selectedSpeechToTextModel: string;
  availableModels: Array<{ provider: string; providerName: string; model: string }>;
  providers: Record<string, ProviderConfig>;
  handleSpeechToTextModelChange: (value: string) => void;
}

export const VocalIntelligenceCard: React.FC<VocalIntelligenceCardProps> = ({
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
      contentClassName="px-7 pb-7 pt-4 max-sm:px-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="shrink-0 text-[13px] font-medium" style={{ color: 'var(--wg-text-3)' }}>{t('models_voice_model')}</div>
        <div className="w-full sm:max-w-md">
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
