import { type GeneralSettingsConfig, DEFAULT_GENERAL_SETTINGS } from '@extension/storage';
import { t } from '@extension/i18n';
import { SettingInlineUnitInput, SettingStepperInput, SettingToggle } from './GeneralSettingsComponents';
import { useGeneralSettings } from './useGeneralSettings';

interface AdvancedSettingsProps {
  isDarkMode?: boolean;
}

/**
 * What the browser-data tools need beyond the install-time set. They are declared optional in the manifest, so the
 * browser asks for them when the user turns the tools on instead of at install — a browsing agent does not need a
 * new user's bookmarks, history and open sessions to start, and asking for them up front was unrelated functionality
 * bundled into one consent.
 */
const BROWSER_DATA_PERMISSIONS: chrome.permissions.Permissions = {
  permissions: [
    'bookmarks',
    'readingList',
    'history',
    'browsingData',
    'sessions',
    'management',
    'system.cpu',
    'system.memory',
  ] as chrome.runtime.ManifestPermissions[],
};

/** What Reset to defaults puts back: exactly the numbers and switches on the Fine-tuning list. */
const TUNING_KEYS = [
  'maxSteps',
  'maxActionsPerStep',
  'maxFailures',
  'planningInterval',
  'actionSettleTimeoutMs',
  'actionDelayMs',
  'minWaitPageLoad',
  'useVision',
  'useVisionForPlanner',
  'displayHighlights',
] as const satisfies readonly (keyof GeneralSettingsConfig)[];

/** Fine-tuning: the numbers behind how the agent works, each said in plain words, with one way back to the defaults. */
export const FineTuning = ({ isDarkMode = false }: AdvancedSettingsProps) => {
  const { settings, update, updateMany } = useGeneralSettings();
  const isDefault = TUNING_KEYS.every(key => settings[key] === DEFAULT_GENERAL_SETTINGS[key]);
  const reset = () => updateMany(Object.fromEntries(TUNING_KEYS.map(key => [key, DEFAULT_GENERAL_SETTINGS[key]])) as Partial<GeneralSettingsConfig>);

  return (
    <div className="flex flex-col">
      <SettingInlineUnitInput id="steps" title={t('options_tune_steps')} desc={t('options_tune_steps_desc')} value={settings.maxSteps} unit={t('options_unit_steps')} isDarkMode={isDarkMode} onChange={value => update('maxSteps', value)} min={1} max={200} />
      <SettingStepperInput id="actions" title={t('options_tune_actions')} desc={t('options_tune_actions_desc')} value={settings.maxActionsPerStep} isDarkMode={isDarkMode} onChange={value => update('maxActionsPerStep', value)} min={1} max={50} />
      <SettingStepperInput id="retries" title={t('options_tune_retries')} desc={t('options_tune_retries_desc')} value={settings.maxFailures} isDarkMode={isDarkMode} onChange={value => update('maxFailures', value)} min={1} max={10} />
      <SettingInlineUnitInput id="replan" title={t('options_tune_replan')} desc={t('options_tune_replan_desc')} value={settings.planningInterval} unit={t('options_unit_steps')} isDarkMode={isDarkMode} onChange={value => update('planningInterval', value)} min={1} max={20} />
      <SettingInlineUnitInput id="settle" title={t('options_tune_settle')} desc={t('options_tune_settle_desc')} value={settings.actionSettleTimeoutMs} unit="ms" isDarkMode={isDarkMode} onChange={value => update('actionSettleTimeoutMs', value)} min={500} max={5000} step={100} />
      <SettingInlineUnitInput id="delay" title={t('options_tune_delay')} desc={t('options_tune_delay_desc')} value={settings.actionDelayMs} unit="ms" isDarkMode={isDarkMode} onChange={value => update('actionDelayMs', value)} min={0} max={1000} step={25} />
      <SettingInlineUnitInput id="slow-pages" title={t('options_tune_slow')} desc={t('options_tune_slow_desc')} value={settings.minWaitPageLoad} unit="ms" isDarkMode={isDarkMode} onChange={value => update('minWaitPageLoad', value)} min={250} max={5000} step={50} />
      <SettingToggle id="vision" title={t('options_tune_vision')} desc={t('options_tune_vision_desc')} checked={settings.useVision} isDarkMode={isDarkMode} onChange={value => update('useVision', value)} />
      <SettingToggle id="planner-vision" title={t('options_tune_plannerVision')} desc={t('options_tune_plannerVision_desc')} checked={settings.useVisionForPlanner} isDarkMode={isDarkMode} onChange={value => update('useVisionForPlanner', value)} />
      <SettingToggle id="highlights" title={t('options_tune_highlights')} desc={t('options_tune_highlights_desc')} checked={settings.displayHighlights} isDarkMode={isDarkMode} onChange={value => update('displayHighlights', value)} />
      <div className="flex items-center justify-between gap-4 px-8 pt-5">
        <p className="wg-meta">{isDefault ? t('options_tune_atDefaults') : t('options_tune_changed')}</p>
        <button type="button" className="wg-btn-soft" disabled={isDefault} onClick={() => void reset()}>
          {t('options_tune_reset')}
        </button>
      </div>
    </div>
  );
};

/** Extra tools: the ones that need more of the browser than a web page, each asking for its access when turned on. */
export const AdvancedSettings = ({ isDarkMode = false }: AdvancedSettingsProps) => {
  const { settings, update } = useGeneralSettings();

  /**
   * Turn the browser-data tools on or off, asking the browser for the access they need.
   *
   * `permissions.request` is only allowed while handling a user gesture, so it must be the first thing this does:
   * nothing may be awaited before it. A refusal leaves the tools off. Turning them off hands the access back.
   */
  const toggleBrowserDataTools = async (enable: boolean) => {
    if (enable) {
      // Granting it all now is optional: a tool whose access is missing asks for it in the panel when a task needs it.
      await chrome.permissions.request(BROWSER_DATA_PERMISSIONS).catch(() => false);
    } else {
      // "Save to bookmarks" when a task ends needs the same access: keep it, or that choice quietly stops working.
      const permissions = BROWSER_DATA_PERMISSIONS.permissions?.filter(name => name !== 'bookmarks' || settings.afterTaskTabs !== 'bookmark');
      await chrome.permissions.remove({ permissions }).catch(() => false);
    }
    await update('enableBrowserDataTools', enable);
  };

  return (
    <div className="flex flex-col">
      <SettingToggle
        id="browser-data"
        title={t('options_advanced_browserDataTools')}
        desc={t('options_advanced_browserDataTools_desc')}
        checked={settings.enableBrowserDataTools}
        isDarkMode={isDarkMode}
        onChange={value => void toggleBrowserDataTools(value)}
      />
      <SettingToggle
        id="advanced-tools"
        title={t('options_advanced_advancedTools')}
        desc={t('options_advanced_advancedTools_desc')}
        checked={settings.enableAdvancedTools}
        isDarkMode={isDarkMode}
        onChange={value => void update('enableAdvancedTools', value)}
      />
    </div>
  );
};
