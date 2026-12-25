import React, { useState } from 'react';
import { FiCpu, FiCheck, FiX, FiSearch, FiGlobe } from 'react-icons/fi';
import { SiOpenai, SiAnthropic, SiGooglegemini, SiGooglecloud, SiMeta, SiOllama, SiAmazonwebservices } from 'react-icons/si';
import { VscAzure } from 'react-icons/vsc';
import { t } from '@extension/i18n';
import { ProviderTypeEnum, getDefaultDisplayNameFromProviderId } from '@extension/storage';

interface ProviderSelectorProps {
  isDarkMode: boolean;
  isProviderSelectorOpen: boolean;
  setIsProviderSelectorOpen: (open: boolean) => void;
  providersFromStorage: Set<string>;
  modifiedProviders: Set<string>;
  handleProviderSelection: (type: ProviderTypeEnum) => void;
}

type Category = 'popular' | 'local' | 'business';
const CATEGORIES: [Category, () => string][] = [
  ['popular', () => t('models_pick_popular')],
  ['local', () => t('models_pick_open')],
  ['business', () => t('models_pick_business')],
];

/** For a service with no logo in the icon set: its initial, never a stand-in picture. */
const Letter = ({ of }: { of: string }) => <span className="text-[13px] font-bold leading-none">{of}</span>;

const PROVIDER_METADATA: Record<string, { category: Category; type: () => string; icon: React.ReactNode }> = {
  [ProviderTypeEnum.OpenAI]: { category: 'popular', type: () => t('models_pick_hosted'), icon: <SiOpenai /> },
  [ProviderTypeEnum.Anthropic]: { category: 'popular', type: () => t('models_pick_hosted'), icon: <SiAnthropic /> },
  [ProviderTypeEnum.Gemini]: { category: 'popular', type: () => t('models_pick_hosted'), icon: <SiGooglegemini /> },
  [ProviderTypeEnum.DeepSeek]: { category: 'popular', type: () => t('models_pick_hosted'), icon: <Letter of="D" /> },
  [ProviderTypeEnum.Grok]: { category: 'popular', type: () => t('models_pick_hosted'), icon: <Letter of="G" /> },
  [ProviderTypeEnum.Ollama]: { category: 'local', type: () => t('models_pick_onComputer'), icon: <SiOllama /> },
  [ProviderTypeEnum.Groq]: { category: 'local', type: () => t('models_pick_hosted'), icon: <Letter of="G" /> },
  [ProviderTypeEnum.Cerebras]: { category: 'local', type: () => t('models_pick_hosted'), icon: <Letter of="C" /> },
  [ProviderTypeEnum.Llama]: { category: 'local', type: () => t('models_pick_hosted'), icon: <SiMeta /> },
  [ProviderTypeEnum.AzureOpenAI]: { category: 'business', type: () => t('models_pick_company'), icon: <VscAzure /> },
  [ProviderTypeEnum.OpenRouter]: { category: 'business', type: () => t('models_pick_many'), icon: <FiGlobe /> },
  [ProviderTypeEnum.Bedrock]: { category: 'business', type: () => t('models_pick_company'), icon: <SiAmazonwebservices /> },
  [ProviderTypeEnum.VertexAI]: { category: 'business', type: () => t('models_pick_company'), icon: <SiGooglecloud /> },
  [ProviderTypeEnum.CustomOpenAI]: { category: 'business', type: () => t('models_pick_ownAddress'), icon: <FiCpu /> },
};

export const ProviderSelector: React.FC<ProviderSelectorProps> = ({
  isDarkMode,
  isProviderSelectorOpen,
  setIsProviderSelectorOpen,
  providersFromStorage,
  modifiedProviders,
  handleProviderSelection,
}) => {
  const [searchQuery, setSearchQuery] = useState('');

  if (!isProviderSelectorOpen) return null;

  const nameOf = (type: ProviderTypeEnum) => (type === ProviderTypeEnum.CustomOpenAI ? t('models_pick_custom') : getDefaultDisplayNameFromProviderId(type));
  const allProviders = Object.values(ProviderTypeEnum);

  const filteredProviders = allProviders.filter(type => {
    return nameOf(type).toLowerCase().includes(searchQuery.trim().toLowerCase());
  });

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes it, as any dialog
    <div
      role="dialog"
      aria-label={t('models_services_add')}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        setIsProviderSelectorOpen(false);
        // Back to the button that opened it, or the keyboard loses its place.
        event.currentTarget.parentElement?.querySelector('button')?.focus();
      }}
      className={`animate-in fade-in zoom-in-95 absolute right-0 z-[999] mt-2 w-[min(480px,calc(100vw-9rem))] overflow-hidden rounded-2xl border shadow-[0_20px_50px_rgba(0,0,0,0.5)] backdrop-blur-md duration-200 ${
      isDarkMode ? 'border-white/10 bg-slate-900' : 'border-slate-200 bg-white'
    }`}>
      {/* Header */}
      <div className="flex items-center justify-between border-b border-white/5 p-5 pb-4">
        <div>
          <h3 className={`font-outfit text-base font-bold tracking-tight ${isDarkMode ? 'text-white' : 'text-slate-900'}`}>{t('models_services_add')}</h3>
          <p className={`text-[12px] ${isDarkMode ? 'text-slate-400' : 'text-slate-500'}`}>{t('models_pick_sub')}</p>
        </div>
        <button
          type="button"
          aria-label={t('models_pick_close')}
          onClick={() => setIsProviderSelectorOpen(false)}
          className={`flex size-8 items-center justify-center rounded-lg transition-all ${isDarkMode ? 'text-slate-400 hover:bg-white/5 hover:text-white' : 'text-slate-400 hover:bg-slate-100 hover:text-slate-900'}`}
        >
          <FiX size={16} />
        </button>
      </div>

      {/* Search */}
      <div className="px-5 pt-4">
        <div className="group relative">
          <FiSearch className={`absolute left-3.5 top-1/2 -translate-y-1/2 text-sm opacity-30 transition-opacity group-focus-within:opacity-100 ${isDarkMode ? 'text-slate-400' : 'text-slate-500'}`} />
          <input 
            type="text"
            // eslint-disable-next-line jsx-a11y/no-autofocus -- opened by the user's click, as a dialog
            autoFocus
            placeholder={t('models_pick_search')}
            aria-label={t('models_pick_search')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={`w-full rounded-xl border py-2.5 pl-10 pr-4 text-xs font-semibold outline-none transition-all ${
              isDarkMode 
                ? 'border-white/5 bg-white/5 text-white focus:border-indigo-500/50 focus:bg-white/[0.08]' 
                : 'border-slate-100 bg-slate-50 text-slate-900 focus:border-indigo-300 focus:bg-white focus:shadow-sm'
            }`}
          />
        </div>
      </div>

      {/* Scrollable Content */}
      <div className="scrollbar-thin max-h-[min(500px,60vh)] overflow-y-auto px-5 py-4">
        {filteredProviders.length === 0 && <p className="py-6 text-center text-[13px] opacity-70">{t('models_pick_none')}</p>}
        {CATEGORIES.map(([category, label]) => {
          const providersInCategory = filteredProviders.filter(type => PROVIDER_METADATA[type]?.category === category);
          if (providersInCategory.length === 0) return null;

          return (
            <div key={category} className="mb-6 last:mb-2">
              <div className="mb-2.5 flex items-center gap-3 px-1">
                <span className={`text-[12px] font-semibold ${isDarkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                  {label()}
                </span>
                <div className={`h-px grow opacity-5 ${isDarkMode ? 'bg-white' : 'bg-slate-900'}`} />
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {providersInCategory.map(type => {
                  const isAdded = providersFromStorage.has(type) || modifiedProviders.has(type);
                  const isAzure = type === ProviderTypeEnum.AzureOpenAI;
                  const isCustom = type === ProviderTypeEnum.CustomOpenAI;
                  const isDisabled = isAdded && !isAzure && !isCustom;
                  const meta = PROVIDER_METADATA[type];

                  return (
                    <button
                      key={type}
                      type="button"
                      onClick={() => handleProviderSelection(type)}
                      disabled={isDisabled}
                      className={`group/item flex items-center gap-3 rounded-xl border p-3 text-left transition-all duration-200 ${
                        isDarkMode 
                          ? 'border-white/5 bg-white/[0.02] hover:border-indigo-500/30 hover:bg-indigo-500/5' 
                          : 'border-slate-100 bg-slate-50/50 hover:border-indigo-200 hover:bg-white hover:shadow-sm'
                      } ${isDisabled ? 'cursor-not-allowed opacity-40 grayscale-[0.5]' : ''}`}
                    >
                      <div className={`flex size-9 shrink-0 items-center justify-center rounded-lg border text-sm transition-transform duration-300 group-hover/item:scale-105 ${
                        isDarkMode ? 'border-white/5 bg-white/5 text-slate-400' : 'border-slate-200 bg-white text-slate-600'
                      }`}>
                        {meta?.icon || <FiCpu />}
                      </div>
                      <div className="flex-1 overflow-hidden">
                        <div className="flex items-center gap-1.5">
                          <span className={`truncate text-[12px] font-bold tracking-tight ${isDarkMode ? 'text-slate-200' : 'text-slate-900'}`}>
                            {nameOf(type)}
                          </span>
                          {isDisabled && <FiCheck size={10} className="shrink-0 text-emerald-500" />}
                        </div>
                        <span className={`block text-[11.5px] ${isDarkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                          {meta?.type()}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
