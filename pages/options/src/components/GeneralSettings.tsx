import { useEffect, useState } from 'react';
import { t } from '@extension/i18n';
import { FiClock, FiCompass, FiGrid, FiLayers, FiMessageCircle, FiTrash2, FiUser, FiX } from 'react-icons/fi';
import { DashboardSection } from './shared/DashboardSection';
import { SettingChoice, SettingToggle } from './GeneralSettingsComponents';
import { WebSearchSettings } from './WebSearchSettings';
import { useGeneralSettings } from './useGeneralSettings';

interface GeneralSettingsProps {
  isDarkMode?: boolean;
}

/** Named lengths for a task; any other stored value (set under Advanced → Fine-tuning) shows as Custom. */
const STEP_PRESETS = { short: 25, normal: 50, long: 100 } as const;
const WAIT_PRESETS = [5, 10, 30, 60] as const;
type AfterTask = 'tidy' | 'bookmark' | 'ungroup' | 'keep';

const section = { colorTheme: 'indigo', headerClassName: 'py-5 px-[18px] min-[641px]:px-7', contentClassName: 'flex flex-col' } as const;

/** General: the everyday choices, each in plain words with presets instead of raw numbers. */
export const GeneralSettings = ({ isDarkMode = false }: GeneralSettingsProps) => {
  const { settings, update, updateMany } = useGeneralSettings();
  const [memoryStatus, setMemoryStatus] = useState('');

  /** The background clears every cross-task memory store, so nothing is left for the next task to read. */
  const forgetSiteMemory = async () => {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'forget_site_memory' });
      setMemoryStatus(reply?.ok ? t('options_memory_forgotten') : t('options_memory_forgetFailed', [String(reply?.error ?? 'unknown')]));
    } catch (error) {
      setMemoryStatus(t('options_memory_forgetFailed', [error instanceof Error ? error.message : String(error)]));
    }
  };

  /** Saving to bookmarks needs the bookmarks permission; asked for here, inside the click, as Chrome requires. */
  const chooseAfterTask = async (value: AfterTask) => {
    if (value === 'bookmark' && !(await chrome.permissions.request({ permissions: ['bookmarks'] }).catch(() => false))) return;
    await updateMany({ afterTaskTabs: value, autoCloseEphemeralTabs: false });
  };

  const length = (Object.entries(STEP_PRESETS).find(([, steps]) => steps === settings.maxSteps)?.[0] ?? 'custom') as keyof typeof STEP_PRESETS | 'custom';
  const wait = String(settings.humanWaitMinutes);

  return (
    <div className="flex flex-col gap-6 pb-10">
      <DashboardSection title={t('options_ask_title')} subtitle={t('options_ask_sub')} icon={<FiMessageCircle size={20} />} isDarkMode={isDarkMode} {...section}>
        <SettingChoice
          id="asking"
          title={t('options_ask_choices')}
          desc={t('options_ask_choices_desc')}
          value={settings.askLevel ?? 'balanced'}
          isDarkMode={isDarkMode}
          onChange={value => update('askLevel', value)}
          options={[
            { value: 'more', label: t('options_ask_more'), hint: t('options_ask_more_hint') },
            { value: 'balanced', label: t('options_ask_balanced'), hint: t('options_ask_balanced_hint') },
            { value: 'less', label: t('options_ask_less'), hint: t('options_ask_less_hint') },
          ]}
        />
        <SettingChoice
          id="waiting"
          title={t('options_wait_title')}
          desc={t('options_wait_desc')}
          value={WAIT_PRESETS.map(String).includes(wait) ? wait : 'custom'}
          isDarkMode={isDarkMode}
          onChange={value => value !== 'custom' && update('humanWaitMinutes', Number(value))}
          options={[
            ...WAIT_PRESETS.map(minutes => ({ value: String(minutes), label: t('options_wait_minutes', [String(minutes)]), hint: t('options_wait_hint', [String(minutes)]) })),
            ...(WAIT_PRESETS.map(String).includes(wait) ? [] : [{ value: 'custom', label: t('options_wait_minutes', [wait]), hint: t('options_wait_hint', [wait]) }]),
          ]}
        />
      </DashboardSection>

      <DashboardSection title={t('options_answers_title')} subtitle={t('options_answers_sub')} icon={<FiCompass size={20} />} isDarkMode={isDarkMode} {...section}>
        <SettingChoice
          id="answer-detail"
          title={t('options_detail_title')}
          desc={t('options_detail_desc')}
          value={settings.answerDetail ?? 'detailed'}
          isDarkMode={isDarkMode}
          onChange={value => update('answerDetail', value)}
          options={[
            { value: 'brief', label: t('options_detail_brief'), hint: t('options_detail_brief_hint') },
            { value: 'standard', label: t('options_detail_standard'), hint: t('options_detail_standard_hint') },
            { value: 'detailed', label: t('options_detail_detailed'), hint: t('options_detail_detailed_hint') },
          ]}
        />
        <SettingChoice
          id="thoroughness"
          title={t('options_thorough_title')}
          desc={t('options_thorough_desc')}
          value={settings.thoroughness ?? 'thorough'}
          isDarkMode={isDarkMode}
          onChange={value => update('thoroughness', value)}
          options={[
            { value: 'quick', label: t('options_thorough_quick'), hint: t('options_thorough_quick_hint') },
            { value: 'thorough', label: t('options_thorough_thorough'), hint: t('options_thorough_thorough_hint') },
            { value: 'exhaustive', label: t('options_thorough_exhaustive'), hint: t('options_thorough_exhaustive_hint') },
          ]}
        />
      </DashboardSection>

      <DashboardSection title={t('options_length_title')} subtitle={t('options_length_sub')} icon={<FiClock size={20} />} isDarkMode={isDarkMode} {...section}>
        <SettingChoice
          id="length"
          title={t('options_length_choice')}
          desc={t('options_length_desc')}
          value={length}
          isDarkMode={isDarkMode}
          onChange={value => value !== 'custom' && update('maxSteps', STEP_PRESETS[value])}
          options={[
            { value: 'short', label: t('options_length_short'), hint: t('options_length_short_hint') },
            { value: 'normal', label: t('options_length_normal'), hint: t('options_length_normal_hint') },
            { value: 'long', label: t('options_length_long'), hint: t('options_length_long_hint') },
            ...(length === 'custom' ? [{ value: 'custom' as const, label: t('options_length_custom', [String(settings.maxSteps)]), hint: t('options_length_custom_hint') }] : []),
          ]}
        />
      </DashboardSection>

      <DashboardSection title={t('options_tabsec_title')} subtitle={t('options_tabsec_sub')} icon={<FiLayers size={20} />} isDarkMode={isDarkMode} {...section}>
        <SettingToggle
          id="grouping"
          title={t('options_grouping_title')}
          desc={t('options_grouping_desc')}
          checked={settings.enableTabGrouping}
          isDarkMode={isDarkMode}
          onChange={value => update('enableTabGrouping', value)}
        />
        <SettingChoice
          id="after-task"
          title={t('options_afterTask_title')}
          desc={t('options_afterTask_desc')}
          value={settings.autoCloseEphemeralTabs ? 'tidy' : settings.afterTaskTabs}
          isDarkMode={isDarkMode}
          onChange={value => void chooseAfterTask(value)}
          options={[
            { value: 'tidy', label: t('options_afterTask_tidy'), hint: t('options_afterTask_tidy_hint') },
            { value: 'bookmark', label: t('options_afterTask_bookmark'), hint: t('options_afterTask_bookmark_hint') },
            { value: 'ungroup', label: t('options_afterTask_ungroup'), hint: t('options_afterTask_ungroup_hint') },
            { value: 'keep', label: t('options_afterTask_keep'), hint: t('options_afterTask_keep_hint') },
          ]}
        />
      </DashboardSection>

      <DashboardSection title={t('options_parts_title')} subtitle={t('options_parts_sub')} icon={<FiGrid size={20} />} isDarkMode={isDarkMode} {...section}>
        <SettingChoice
          id="parts"
          title={t('options_parts_choice')}
          desc={t('options_parts_desc')}
          value={String(settings.maxParallelWorkers)}
          isDarkMode={isDarkMode}
          onChange={value => update('maxParallelWorkers', Number(value))}
          options={['1', '2', '3', '4', '5'].map(n => ({ value: n, label: n, hint: n === '1' ? t('options_parts_one') : t('options_parts_many', [n]) }))}
        />
      </DashboardSection>

      <div id="search">
        <WebSearchSettings isDarkMode={isDarkMode} />
      </div>

      <div id="personal-memory">
        <DashboardSection title={t('options_personal_title')} subtitle={t('options_personal_sub')} icon={<FiUser size={20} />} isDarkMode={isDarkMode} {...section}>
          <SettingToggle
            id="personal-memory-toggle"
            title={t('options_personal_toggle')}
            desc={t('options_personal_toggle_desc')}
            checked={settings.personalMemory ?? true}
            onChange={value => update('personalMemory', value)}
          />
          <PersonalFacts isDarkMode={isDarkMode} />
        </DashboardSection>
      </div>

      <div id="memory">
        <DashboardSection
          title={t('options_memory_title')}
          subtitle={t('options_memory_subtitle')}
          icon={<FiTrash2 size={20} />}
          isDarkMode={isDarkMode}
          colorTheme="indigo"
          headerClassName="py-5 px-[18px] min-[641px]:px-7"
          contentClassName="flex flex-col"
        >
          <div className={`flex flex-wrap items-center justify-between gap-6 px-8 py-6 ${isDarkMode ? 'text-slate-300' : 'text-slate-600'}`}>
            <p role="status" className="max-w-lg font-sans text-[13px] leading-relaxed">{memoryStatus || t('options_memory_desc')}</p>
            <button
              type="button"
              onClick={forgetSiteMemory}
              className={`rounded-xl px-4 py-2 text-[11.5px] font-semibold transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-600 ${isDarkMode ? 'bg-white/5 text-white hover:bg-white/10' : 'bg-slate-100 text-slate-900 hover:bg-slate-200'}`}
            >
              {t('options_memory_forget')}
            </button>
          </div>
        </DashboardSection>
      </div>
    </div>
  );
};

interface Fact {
  id: string;
  text: string;
}

const PERSONAL_KEY = 'wg_mem:personal';

/** What WebGenie remembers about the user: each fact can be deleted, one can be added, or all forgotten. */
const PersonalFacts = ({ isDarkMode }: { isDarkMode: boolean }) => {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    const read = () => chrome.storage.local.get(PERSONAL_KEY).then(stored => setFacts(Array.isArray(stored[PERSONAL_KEY]) ? stored[PERSONAL_KEY] : []));
    void read();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>) => PERSONAL_KEY in changes && void read();
    chrome.storage.local.onChanged.addListener(onChange);
    return () => chrome.storage.local.onChanged.removeListener(onChange);
  }, []);

  /** The background owns the list; a refusal or a failure is said under it, never dropped. */
  const send = async (message: Record<string, unknown>): Promise<boolean> => {
    const reply = await chrome.runtime.sendMessage({ type: 'personal_memory', ...message }).catch(error => ({ ok: false, error: String(error) }));
    setNote(reply?.refused ? t('options_personal_refused', [String(reply.refused)]) : reply?.ok ? '' : t('options_personal_failed', [String(reply?.error ?? 'unknown')]));
    return Boolean(reply?.ok && !reply.refused);
  };
  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    if (await send({ action: 'add', text: draft })) setDraft('');
  };

  const muted = isDarkMode ? 'text-slate-400' : 'text-slate-500';
  const button = `rounded-xl px-4 py-2 text-[11.5px] font-semibold transition-all ${isDarkMode ? 'bg-white/5 text-white hover:bg-white/10' : 'bg-slate-100 text-slate-900 hover:bg-slate-200'}`;
  return (
    <div className={`flex flex-col gap-3 px-8 py-6 font-sans text-[13px] ${isDarkMode ? 'text-slate-200' : 'text-slate-700'}`}>
      {facts.length === 0 ? (
        <p className={muted}>{t('options_personal_empty')}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {facts.map(fact => (
            <li key={fact.id} className="flex items-center justify-between gap-3">
              <span className="min-w-0 flex-1">{fact.text}</span>
              <button type="button" aria-label={t('options_personal_delete', [fact.text])} className={muted} onClick={() => void send({ action: 'remove', id: fact.id })}>
                <FiX size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="flex gap-2">
        <input
          value={draft}
          maxLength={200}
          onChange={event => setDraft(event.target.value)}
          placeholder={t('options_personal_placeholder')}
          aria-label={t('options_personal_placeholder')}
          className={`min-w-0 flex-1 rounded-xl border px-3 py-2 ${isDarkMode ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white'}`}
        />
        <button type="submit" className={button}>
          {t('options_personal_add')}
        </button>
      </form>
      <p role="status" className="text-[12px]" style={{ color: 'var(--wg-err)' }}>
        {note}
      </p>
      {facts.length > 0 && (
        <button type="button" className={`${button} self-start`} onClick={() => window.confirm(t('options_personal_clearConfirm')) && void send({ action: 'clear' })}>
          {t('options_personal_clear')}
        </button>
      )}
    </div>
  );
};
