import { t } from '@extension/i18n';
import type { TaskMode } from '@extension/storage';
import { IconModeAuto, IconModeNormal, IconModeResearch, IconModeSwarm } from './icons';

/** The four ways a task can run, in menu order, each with its own colour (--wg-mode-*). */
export const MODES: { id: TaskMode; Icon: typeof IconModeAuto; label: () => string; desc: () => string }[] = [
  { id: 'auto', Icon: IconModeAuto, label: () => t('swarm_mode_auto'), desc: () => t('mode_auto_desc') },
  { id: 'normal', Icon: IconModeNormal, label: () => t('swarm_mode_normal'), desc: () => t('mode_normal_desc') },
  { id: 'swarm', Icon: IconModeSwarm, label: () => t('swarm_mode_swarm'), desc: () => t('mode_swarm_desc') },
  { id: 'research', Icon: IconModeResearch, label: () => t('research_mode'), desc: () => t('mode_research_desc') },
];

export const modeOf = (id: TaskMode) => MODES.find(m => m.id === id) ?? MODES[0];

export const modeColor = (id: TaskMode) => `var(--wg-mode-${id})`;
