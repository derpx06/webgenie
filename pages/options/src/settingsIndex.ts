import { t } from '@extension/i18n';
import type { TabTypes } from './Options';

/** Folds on the Advanced tab; a search hit inside one opens it first. */
export type FoldId = 'tune' | 'tools' | 'usage' | 'developer' | 'traces';

export interface SettingEntry {
  tab: TabTypes;
  /** The row's element id, also the deep link: #general/after-task. */
  id: string;
  fold?: FoldId;
  title: () => string;
  /** Extra words people might search for that are not in the title. */
  words?: string;
}

/**
 * Every setting Find a setting can jump to. A row added to a page needs its `id` here too, or search cannot reach it.
 * ponytail: a hand-kept list; derive it from the pages if it drifts.
 */
export const SETTINGS_INDEX: SettingEntry[] = [
  { tab: 'models', id: 'services', title: () => t('models_services_title'), words: 'api key provider openai anthropic gemini vertex ollama azure' },
  { tab: 'models', id: 'roles', title: () => t('models_roles_title'), words: 'planner navigator backup model temperature thinking' },
  { tab: 'models', id: 'voice', title: () => t('models_voice_title'), words: 'microphone speech dictation' },
  { tab: 'general', id: 'asking', title: () => t('options_ask_choices'), words: 'questions decide confirm' },
  { tab: 'general', id: 'waiting', title: () => t('options_wait_title'), words: 'answer timeout minutes pause' },
  { tab: 'general', id: 'length', title: () => t('options_length_title'), words: 'steps limit long short' },
  { tab: 'general', id: 'grouping', title: () => t('options_grouping_title'), words: 'tab group colour' },
  { tab: 'general', id: 'after-task', title: () => t('options_afterTask_title'), words: 'close tabs bookmark ungroup tidy finish done' },
  { tab: 'general', id: 'parts', title: () => t('options_parts_title'), words: 'parallel workers at once split' },
  { tab: 'general', id: 'search', title: () => t('options_search_title'), words: 'tavily brave exa google bing duckduckgo' },
  { tab: 'general', id: 'memory', title: () => t('options_memory_title'), words: 'forget clear site memory' },
  { tab: 'general', id: 'personal-memory', title: () => t('options_personal_title'), words: 'remember me personal facts about me profile privacy' },
  { tab: 'general', id: 'answer-detail', title: () => t('options_detail_title'), words: 'answer length detailed brief short long sources table' },
  { tab: 'general', id: 'thoroughness', title: () => t('options_thorough_title'), words: 'explore thorough quick exhaustive research depth' },
  { tab: 'appearance', id: 'theme', title: () => t('appearance_theme'), words: 'colour color gold genie' },
  { tab: 'appearance', id: 'scheme', title: () => t('appearance_scheme'), words: 'dark light system' },
  { tab: 'appearance', id: 'text-size', title: () => t('appearance_text'), words: 'font size bigger smaller' },
  { tab: 'appearance', id: 'default-mode', title: () => t('appearance_defaultMode'), words: 'auto research parallel normal' },
  { tab: 'appearance', id: 'on-page', title: () => t('appearance_onPage'), words: 'cursor border capsule overlay' },
  { tab: 'firewall', id: 'sites', title: () => t('options_tabs_sites'), words: 'allow block firewall domains' },
  { tab: 'advanced', fold: 'tune', id: 'steps', title: () => t('options_tune_steps') },
  { tab: 'advanced', fold: 'tune', id: 'actions', title: () => t('options_tune_actions') },
  { tab: 'advanced', fold: 'tune', id: 'retries', title: () => t('options_tune_retries'), words: 'failures retry' },
  { tab: 'advanced', fold: 'tune', id: 'replan', title: () => t('options_tune_replan'), words: 'planning interval' },
  { tab: 'advanced', fold: 'tune', id: 'settle', title: () => t('options_tune_settle'), words: 'timeout wait' },
  { tab: 'advanced', fold: 'tune', id: 'delay', title: () => t('options_tune_delay'), words: 'speed slow' },
  { tab: 'advanced', fold: 'tune', id: 'slow-pages', title: () => t('options_tune_slow'), words: 'page load' },
  { tab: 'advanced', fold: 'tune', id: 'vision', title: () => t('options_tune_vision'), words: 'screenshot image' },
  { tab: 'advanced', fold: 'tune', id: 'planner-vision', title: () => t('options_tune_plannerVision'), words: 'screenshot image' },
  { tab: 'advanced', fold: 'tune', id: 'highlights', title: () => t('options_tune_highlights'), words: 'boxes numbers' },
  { tab: 'advanced', fold: 'tools', id: 'browser-data', title: () => t('options_advanced_browserDataTools'), words: 'history bookmarks downloads' },
  { tab: 'advanced', fold: 'tools', id: 'advanced-tools', title: () => t('options_advanced_advancedTools'), words: 'javascript api download files' },
  { tab: 'advanced', fold: 'usage', id: 'fold-usage', title: () => t('options_fold_usage'), words: 'tokens cost analytics' },
  { tab: 'advanced', fold: 'developer', id: 'fold-developer', title: () => t('options_fold_developer'), words: 'debug langsmith' },
  { tab: 'advanced', fold: 'traces', id: 'fold-traces', title: () => t('options_tabs_traces'), words: 'logs download jsonl' },
];

/** Settings whose title or extra words contain every word typed, best (title starts with it) first. */
export function findSettings(query: string): SettingEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored = SETTINGS_INDEX.map(entry => {
    const title = entry.title().toLowerCase();
    const hay = `${title} ${entry.words ?? ''}`;
    return { entry, ok: words.every(word => hay.includes(word)), rank: title.startsWith(words[0]) ? 0 : title.includes(words[0]) ? 1 : 2 };
  });
  return scored.filter(item => item.ok).sort((a, b) => a.rank - b.rank).map(item => item.entry);
}
