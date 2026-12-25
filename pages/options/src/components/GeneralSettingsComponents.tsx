import React, { useState } from 'react';

/**
 * The rows every settings page is built from, on the shared tokens (tokens.css, index.css): a plain title, one line on
 * what changes for you, and the control at the right (or below, for a choice). `isDarkMode` is still accepted so the
 * pages need no change; the theme comes from the page's data attributes.
 */

type Severity = 'caution' | 'dangerous';

interface RowText {
  /** Anchor for Find a setting and deep links (#tab/id). */
  id?: string;
  title: string;
  desc: string;
  isDarkMode?: boolean;
  severity?: Severity;
}

const Text = ({ title, desc, severity }: Pick<RowText, 'title' | 'desc' | 'severity'>) => (
  <div className="min-w-0 flex-1">
    <h3 className={`wg-row-title ${severity ? `wg-row-${severity}` : ''}`}>{title}</h3>
    <p className="wg-row-desc">{desc}</p>
  </div>
);

/** Arrow keys for a row of choices, put on each radio: they move to the next choice in the group and pick it. */
export const radioArrows = (event: React.KeyboardEvent<HTMLElement>) => {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  const choices = Array.from(event.currentTarget.closest('[role="radiogroup"]')?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
  // From the focused choice, not the stored value: one that was refused (a denied permission) must not trap the keys.
  const from = choices.indexOf(event.currentTarget);
  if (!step || from < 0) return;
  event.preventDefault();
  const next = choices[(from + step + choices.length) % choices.length];
  next.focus();
  next.click();
};

interface ToggleProps extends RowText {
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export const SettingToggle: React.FC<ToggleProps> = ({ id, title, desc, checked, onChange, severity }) => (
  <div id={id} className="wg-row">
    <Text title={title} desc={desc} severity={severity} />
    <button type="button" role="switch" aria-checked={checked} aria-label={title} className="wg-switch" onClick={() => onChange(!checked)} />
  </div>
);

interface StepperInputProps extends RowText {
  value: number;
  min: number;
  max: number;
  onChange: (val: number) => void;
}

export const SettingStepperInput: React.FC<StepperInputProps> = ({ id, title, desc, value, min, max, onChange, severity }) => (
  <div id={id} className="wg-row">
    <Text title={title} desc={desc} severity={severity} />
    <div className="wg-stepper" role="group" aria-label={title}>
      <button type="button" aria-label="−" disabled={value <= min} onClick={() => onChange(Math.max(min, value - 1))}>
        −
      </button>
      <output aria-live="polite">{value}</output>
      <button type="button" aria-label="+" disabled={value >= max} onClick={() => onChange(Math.min(max, value + 1))}>
        +
      </button>
    </div>
  </div>
);

interface InlineUnitInputProps extends RowText {
  value: number;
  unit: string;
  min: number;
  max: number;
  step?: number;
  onChange: (val: number) => void;
}

export const SettingInlineUnitInput: React.FC<InlineUnitInputProps> = ({ id, title, desc, value, unit, min, max, step = 1, onChange, severity }) => {
  // What is being typed, until the field is left. Pulling each keystroke into the range made most numbers impossible to
  // type: with a least of 500, the "1" of 1500 became 500 at once.
  const [draft, setDraft] = useState<string | null>(null);
  const finish = () => {
    const typed = parseInt(draft ?? '', 10);
    if (Number.isFinite(typed)) onChange(Math.min(max, Math.max(min, typed)));
    setDraft(null);
  };
  return (
    <div id={id} className="wg-row">
      <Text title={title} desc={desc} severity={severity} />
      <label className="wg-unit-input" title={`${min}–${max}`}>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft ?? value}
          aria-label={`${title} (${min}–${max} ${unit})`}
          onChange={event => {
            setDraft(event.target.value);
            const typed = Number(event.target.value);
            if (event.target.value && Number.isInteger(typed) && typed >= min && typed <= max) onChange(typed);
          }}
          onBlur={finish}
          onKeyDown={event => event.key === 'Enter' && finish()}
        />
        <span>{unit}</span>
      </label>
    </div>
  );
};

export interface TextInputProps extends RowText {
  value: string;
  placeholder?: string;
  onChange: (val: string) => void;
  isSecret?: boolean;
}

export const SettingTextInput: React.FC<TextInputProps> = ({ id, title, desc, value, placeholder = '', onChange, isSecret = false }) => {
  // Shows what is typed while the field has focus: the saved value comes back a moment later and dropped fast typing.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div id={id} className="wg-row">
      <Text title={title} desc={desc} />
      <input
        type={isSecret ? 'password' : 'text'}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={draft ?? value}
        aria-label={title}
        onChange={event => {
          setDraft(event.target.value);
          onChange(event.target.value.trim());
        }}
        onBlur={() => setDraft(null)}
        className="wg-text-input"
      />
    </div>
  );
};

interface ChoiceProps<T extends string> {
  /** Anchor for Find a setting and deep links (#tab/id). */
  id?: string;
  title: string;
  desc: string;
  value: T;
  options: { value: T; label: string; hint: string }[];
  isDarkMode?: boolean;
  onChange: (value: T) => void;
}

/** One setting with a few named values: a segmented control (arrow keys move), and what the chosen one does under it. */
export function SettingChoice<T extends string>({ id, title, desc, value, options, onChange }: ChoiceProps<T>) {
  const current = options.find(option => option.value === value);
  return (
    <div id={id} className="wg-row wg-row-stack">
      <Text title={title} desc={desc} />
      <div className="wg-seg" role="radiogroup" aria-label={title}>
        {options.map(option => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              title={option.label}
              tabIndex={selected || (!current && option === options[0]) ? 0 : -1}
              onKeyDown={radioArrows}
              onClick={() => onChange(option.value)}>
              {option.label}
            </button>
          );
        })}
      </div>
      {current && <p className="wg-row-hint">{current.hint}</p>}
    </div>
  );
}
