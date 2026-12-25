import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { t } from '@extension/i18n';
import {
  appearanceSettingsStore,
  generalSettingsStore,
  type AppearanceTheme,
  type ColorScheme,
  type TaskMode,
  type TextSize,
} from '@extension/storage';
import type { Appearance } from '../useAppearance';
import { radioArrows } from './GeneralSettingsComponents';

/** Each theme's own colours, for its preview card (the card shows the theme, not the one in use). */
const THEMES: { id: AppearanceTheme; name: () => string; desc: () => string; bg: string; s: string; p: string; q: string }[] = [
  { id: 'genie', name: () => t('appearance_theme_genie'), desc: () => t('appearance_theme_genie_desc'), bg: '#111012', s: '#201f22', p: '#E8B56A', q: '#E88FA8' },
  { id: 'lamplight', name: () => t('appearance_theme_lamplight'), desc: () => t('appearance_theme_lamplight_desc'), bg: '#111012', s: '#201f22', p: '#E8B56A', q: '#F4D29C' },
  { id: 'ember', name: () => t('appearance_theme_ember'), desc: () => t('appearance_theme_ember_desc'), bg: '#120f0e', s: '#221d1b', p: '#F0A35E', q: '#E27D6E' },
  { id: 'dusk', name: () => t('appearance_theme_dusk'), desc: () => t('appearance_theme_dusk_desc'), bg: '#121013', s: '#221f23', p: '#E88FA8', q: '#F2B8B0' },
  { id: 'graphite', name: () => t('appearance_theme_graphite'), desc: () => t('appearance_theme_graphite_desc'), bg: '#111111', s: '#212121', p: '#D6D0C7', q: '#968F87' },
];

const SCHEMES: { id: ColorScheme; label: () => string }[] = [
  { id: 'dark', label: () => t('appearance_scheme_dark') },
  { id: 'light', label: () => t('appearance_scheme_light') },
  { id: 'system', label: () => t('appearance_scheme_system') },
];

const SIZES: { id: TextSize; label: () => string }[] = [
  { id: 'sm', label: () => t('appearance_text_sm') },
  { id: 'md', label: () => t('appearance_text_md') },
  { id: 'lg', label: () => t('appearance_text_lg') },
];

const MODES: { id: TaskMode; label: () => string }[] = [
  { id: 'auto', label: () => t('swarm_mode_auto') },
  { id: 'normal', label: () => t('swarm_mode_normal') },
  { id: 'swarm', label: () => t('swarm_mode_swarm') },
  { id: 'research', label: () => t('research_mode') },
];

const Section = ({ id, title, hint, children }: { id?: string; title: string; hint?: string; children: ReactNode }) => (
  <section id={id} className="flex flex-col gap-3">
    <div>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {hint && <p className="mt-0.5 text-[13px]" style={{ color: 'var(--wg-text-3)' }}>{hint}</p>}
    </div>
    {children}
  </section>
);

function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: { id: T; label: () => string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="wg-seg" role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} tabIndex={value === o.id ? 0 : -1} onKeyDown={radioArrows} onClick={() => onChange(o.id)}>
          {o.label()}
        </button>
      ))}
    </div>
  );
}

const Row = ({ id, title, desc, checked, onChange }: { id?: string; title: string; desc: string; checked: boolean; onChange: (v: boolean) => void }) => (
  <div id={id} className="flex items-center gap-6 px-5 py-4">
    <div className="flex-1">
      <p className="text-[14px] font-medium">{title}</p>
      <p className="mt-0.5 text-[13px]" style={{ color: 'var(--wg-text-3)' }}>
        {desc}
      </p>
    </div>
    <button type="button" role="switch" aria-checked={checked} aria-label={title} className="wg-switch" onClick={() => onChange(!checked)} />
  </div>
);

/** How WebGenie looks: theme, light or dark, text size, motion, the agent on the page, and the mode new chats start in. */
export const AppearanceSettings = ({ appearance }: { appearance: Appearance }) => {
  const set = (patch: Parameters<typeof appearanceSettingsStore.updateSettings>[0]) => void appearanceSettingsStore.updateSettings(patch);
  const [onPage, setOnPage] = useState(true);

  useEffect(() => {
    const read = () => void generalSettingsStore.getSettings().then(s => setOnPage(s.showAmbientBorder || s.showStatusCapsule));
    read();
    return generalSettingsStore.subscribe(read);
  }, []);

  return (
    <div className="flex flex-col gap-9">
      <Section id="theme" title={t('appearance_theme')} hint={t('appearance_theme_hint')}>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3" role="radiogroup" aria-label={t('appearance_theme')}>
          {THEMES.map(theme => {
            const on = appearance.theme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on ? 0 : -1} onKeyDown={radioArrows}
                onClick={() => set({ theme: theme.id })}
                className="wg-theme-card"
                style={{ '--c-p': theme.p, '--c-q': theme.q } as CSSProperties}>
                <span className="wg-theme-preview" style={{ background: theme.bg }} aria-hidden="true">
                  <span className="wg-theme-glow" />
                  <span className="wg-theme-bubble" style={{ background: theme.s }} />
                  <span className="wg-theme-line" style={{ background: theme.s }} />
                  <span className="wg-theme-btn" style={{ background: theme.p }} />
                </span>
                <span className="flex items-center gap-2 px-3.5 pt-3">
                  <span className="size-2.5 rounded-full" style={{ background: theme.p }} />
                  <span className="size-2.5 rounded-full" style={{ background: theme.q }} />
                  <span className="text-[14px] font-medium">{theme.name()}</span>
                </span>
                <span className="px-3.5 pb-3.5 pt-0.5 text-left text-[12.5px]" style={{ color: 'var(--wg-text-3)' }}>
                  {theme.desc()}
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      <div className="grid gap-9 md:grid-cols-2">
        <Section id="scheme" title={t('appearance_scheme')}>
          <Segmented label={t('appearance_scheme')} options={SCHEMES} value={appearance.scheme} onChange={scheme => set({ scheme })} />
        </Section>
        <Section id="text-size" title={t('appearance_text')}>
          <Segmented label={t('appearance_text')} options={SIZES} value={appearance.textSize} onChange={textSize => set({ textSize })} />
        </Section>
      </div>

      <Section id="default-mode" title={t('appearance_defaultMode')} hint={t('appearance_defaultMode_hint')}>
        <div className="wg-seg" role="radiogroup" aria-label={t('appearance_defaultMode')}>
          {MODES.map(m => (
            <button key={m.id} type="button" role="radio" aria-checked={appearance.defaultMode === m.id} tabIndex={appearance.defaultMode === m.id ? 0 : -1} onKeyDown={radioArrows} onClick={() => set({ defaultMode: m.id })}>
              <span className="mr-2 inline-block size-2 rounded-full align-middle" style={{ background: `var(--wg-mode-${m.id})` }} />
              {m.label()}
            </button>
          ))}
        </div>
      </Section>

      <div className="wg-fold divide-y" style={{ borderColor: 'var(--wg-border)' }}>
        <Row title={t('appearance_motion')} desc={t('appearance_motion_desc')} checked={appearance.animations} onChange={animations => set({ animations })} />
        <Row
          id="on-page"
          title={t('appearance_onPage')}
          desc={t('appearance_onPage_desc')}
          checked={onPage}
          onChange={v => void generalSettingsStore.updateSettings({ showAmbientBorder: v, showStatusCapsule: v })}
        />
      </div>
    </div>
  );
};
