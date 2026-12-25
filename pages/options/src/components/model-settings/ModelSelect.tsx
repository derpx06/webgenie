import { FiChevronDown } from 'react-icons/fi';
import { t } from '@extension/i18n';

export interface AvailableModel {
  provider: string;
  providerName: string;
  model: string;
}

interface ModelSelectProps {
  label: string;
  /** What no choice means here, such as "Not set". */
  emptyLabel: string;
  /** `provider>model`, or empty. */
  value: string;
  models: AvailableModel[];
  nameOf?: (item: AvailableModel) => string;
  onChange: (value: string) => void;
}

/** Picks a model, grouped by service so typing a model's name finds it. A choice that is gone stays visible as such. */
export const ModelSelect = ({ label, emptyLabel, value, models, nameOf = item => item.model, onChange }: ModelSelectProps) => {
  const services = [...new Map(models.map(item => [item.provider, item.providerName]))];
  const isListed = !value || models.some(item => `${item.provider}>${item.model}` === value);
  return (
    <span className="relative block">
      <select
        aria-label={label}
        className="w-full cursor-pointer appearance-none truncate rounded-lg bg-transparent py-1 pr-8 text-sm font-medium outline-none disabled:cursor-default disabled:opacity-60"
        disabled={models.length === 0 && !value}
        value={value}
        onChange={event => onChange(event.target.value)}>
        <option value="">{emptyLabel}</option>
        {!isListed && <option value={value}>{t('models_field_gone', [value.split('>')[1] ?? value])}</option>}
        {services.map(([provider, name]) => (
          <optgroup key={provider} label={name}>
            {models
              .filter(item => item.provider === provider)
              .map(item => (
                <option key={item.model} value={`${provider}>${item.model}`}>
                  {nameOf(item)}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      <FiChevronDown className="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 opacity-50" />
    </span>
  );
};
