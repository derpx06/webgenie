import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { firewallStore, parseSiteRule } from '@extension/storage';
import { t } from '@extension/i18n';
import { FiPlus, FiShield, FiTrash2 } from 'react-icons/fi';
import { DashboardSection } from './shared/DashboardSection';
import { SettingToggle, radioArrows } from './GeneralSettingsComponents';

interface FirewallSettingsProps {
  isDarkMode: boolean;
}

type RuleKind = 'allow' | 'deny';

/** Which sites the agent may open: a switch, the rules, and a field that takes a name or a pasted address. */
export const FirewallSettings = ({ isDarkMode }: FirewallSettingsProps) => {
  const [isEnabled, setIsEnabled] = useState(true);
  const [allowList, setAllowList] = useState<string[]>([]);
  const [denyList, setDenyList] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [kind, setKind] = useState<RuleKind>('deny');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const settings = await firewallStore.getFirewall();
    setIsEnabled(settings.enabled);
    setAllowList(settings.allowList);
    setDenyList(settings.denyList);
  }, []);

  useEffect(() => {
    void load();
    return firewallStore.subscribe(() => void load());
  }, [load]);

  /** Several can be pasted at once, separated by spaces, commas or lines. What could not be read stays in the field. */
  const addRules = async (event: FormEvent) => {
    event.preventDefault();
    const typed = draft.split(/[\s,;]+/).filter(Boolean);
    if (typed.length === 0) return;
    const bad = typed.filter(entry => !parseSiteRule(entry));
    const good = typed.filter(entry => parseSiteRule(entry));
    for (const entry of good) await (kind === 'allow' ? firewallStore.addToAllowList(entry) : firewallStore.addToDenyList(entry));
    setDraft(bad.join(' '));
    // "amazon" is a valid name to compare with, but no address ends in it.
    const short = good.map(entry => parseSiteRule(entry) ?? '').find(rule => !rule.includes('.') && rule !== 'localhost');
    setNote(bad.length > 0 ? t('sites_err_notASite', [bad.join(', ')]) : short ? t('sites_note_noEnding', [short]) : '');
  };

  const summary = !isEnabled
    ? t('sites_state_off')
    : allowList.length > 0
      ? t('sites_state_only', [String(allowList.length)])
      : denyList.length > 0
        ? t('sites_state_except', [String(denyList.length)])
        : t('sites_state_none');

  const rules: { rule: string; of: RuleKind }[] = [...allowList.map(rule => ({ rule, of: 'allow' as const })), ...denyList.map(rule => ({ rule, of: 'deny' as const }))];
  const kinds: [RuleKind, string][] = [
    ['deny', t('sites_block')],
    ['allow', t('sites_allow')],
  ];

  return (
    <div id="sites" className="flex flex-col gap-6 pb-10">
      <DashboardSection title={t('sites_rules_title')} subtitle={t('sites_rules_sub')} icon={<FiShield size={20} />} isDarkMode={isDarkMode} colorTheme="slate">
        <SettingToggle
          title={t('sites_toggle')}
          desc={summary}
          checked={isEnabled}
          onChange={enabled => void firewallStore.updateFirewall({ enabled })}
        />
        <div className="flex flex-col gap-4 border-t px-7 py-5 max-sm:px-4" style={{ borderColor: 'var(--wg-border)' }}>
          <form onSubmit={addRules} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              className="wg-text-input min-w-48 flex-1"
              placeholder={t('sites_placeholder')}
              aria-label={t('sites_placeholder')}
              aria-describedby="wg-sites-note"
              value={draft}
              onChange={event => setDraft(event.target.value)}
            />
            <div className="wg-seg w-44" role="radiogroup" aria-label={t('sites_kind')}>
              {kinds.map(([value, label]) => (
                <button key={value} type="button" role="radio" aria-checked={kind === value} tabIndex={kind === value ? 0 : -1} onKeyDown={radioArrows} onClick={() => setKind(value)}>
                  {label}
                </button>
              ))}
            </div>
            <button
              type="submit"
              disabled={!draft.trim()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-indigo-500 px-4 text-[13px] font-semibold text-slate-950 transition-colors hover:bg-indigo-400 disabled:opacity-40">
              <FiPlus size={14} />
              {t('options_firewall_btnAdd')}
            </button>
          </form>
          <p id="wg-sites-note" role="status" className="text-[13px]" style={{ color: note ? 'var(--wg-err)' : 'var(--wg-text-3)' }}>
            {note || t('sites_hint')}
          </p>

          {rules.length > 0 && (
            <ul className="flex flex-col gap-2">
              {rules.map(({ rule, of }) => (
                <li
                  key={`${of}-${rule}`}
                  className={`flex items-center gap-3 rounded-xl border py-1.5 pl-4 pr-2 ${isEnabled ? '' : 'opacity-60'}`}
                  style={{ borderColor: 'var(--wg-border)' }}>
                  <span className="shrink-0 text-[12px] font-semibold" style={{ color: of === 'allow' ? 'var(--wg-ok)' : 'var(--wg-err)' }}>
                    {of === 'allow' ? t('sites_allow') : t('sites_block')}
                  </span>
                  <span className="min-w-0 flex-1 break-all font-mono text-[13px]">{rule}</span>
                  {rule.includes('/') && <span className="wg-meta shrink-0">{t('sites_pageOnly')}</span>}
                  <button
                    type="button"
                    aria-label={`${t('options_firewall_btnRemove')} ${rule}`}
                    onClick={() => void (of === 'allow' ? firewallStore.removeFromAllowList(rule) : firewallStore.removeFromDenyList(rule))}
                    className="flex size-8 shrink-0 items-center justify-center rounded-lg opacity-60 transition hover:bg-red-500/10 hover:text-red-500 hover:opacity-100 focus-visible:opacity-100">
                    <FiTrash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DashboardSection>

      <DashboardSection title={t('sites_how_title')} subtitle={t('sites_how_sub')} icon={<FiShield size={20} />} isDarkMode={isDarkMode} colorTheme="teal">
        <ul className="flex list-disc flex-col gap-2 py-5 pl-12 pr-7 text-[13px] leading-relaxed" style={{ color: 'var(--wg-text-2)' }}>
          {t('sites_how')
            .split('\n')
            .map(line => (
              <li key={line}>{line}</li>
            ))}
        </ul>
      </DashboardSection>
    </div>
  );
};
