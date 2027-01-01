/**
 * Activity Engine
 *
 * Subscribes to the existing AgentEvent stream and translates execution
 * lifecycle events into semantic tab state / workflow stage transitions.
 *
 * This is the intelligence hub that keeps TabRegistry synchronized with
 * what the AI agent is actually doing at every moment.
 *
 * Key responsibilities:
 * - Map ExecutionState → WorkflowStage → visual glow color
 * - Update TabRegistry with the active tab's current stage
 * - Send enriched AGENT_STATUS messages to the content script of the tab the agent works in
 * - Handle task completion cleanup (mark tabs complete, close ephemeral ones)
 */

import { t } from '@extension/i18n';
import { createLogger } from '../../log';
import type { TabRegistry } from '../tab-registry/registry';
import type { TaskGroupManager } from '../task-groups/manager';
import {
  ExecutionState,
  Actors,
} from '../../agent/event/types';
import type { AgentEvent } from '../../agent/event/types';
import {
  TabState,
  WorkflowStage,
  tabOrchestrationStore,
 appearanceSettingsStore, generalSettingsStore, THEME_RGB } from '@extension/storage';
import type { GeneralSettingsConfig } from '@extension/storage';

const logger = createLogger('ActivityEngine');

// ---------------------------------------------------------------------------
// ExecutionState → WorkflowStage mapping
// ---------------------------------------------------------------------------

function deriveWorkflowStage(event: AgentEvent): WorkflowStage {
  const { actor, state, data } = event;
  const details = (data?.details ?? '').toLowerCase();

  switch (state) {
    case ExecutionState.TASK_START:
    case ExecutionState.STEP_START:
      if (actor === Actors.PLANNER) return WorkflowStage.PLANNING;
      return WorkflowStage.RESEARCHING;

    case ExecutionState.ACT_START: {
      // Infer from action details string (navigator action names)
      if (details.includes('type') || details.includes('input') || details.includes('fill'))
        return WorkflowStage.TYPING;
      if (details.includes('click') || details.includes('scroll') || details.includes('select'))
        return WorkflowStage.CLICKING;
      if (details.includes('navigate') || details.includes('goto') || details.includes('open'))
        return WorkflowStage.RESEARCHING;
      if (details.includes('extract') || details.includes('compare') || details.includes('read'))
        return WorkflowStage.COMPARING;
      return WorkflowStage.RESEARCHING;
    }

    case ExecutionState.ACT_ASK_HUMAN:
      return WorkflowStage.WAITING;

    case ExecutionState.TASK_PAUSE:
      return WorkflowStage.WAITING;

    case ExecutionState.TASK_OK:
    case ExecutionState.STEP_OK:
    case ExecutionState.ACT_OK:
      return WorkflowStage.COMPLETED;

    case ExecutionState.TASK_FAIL:
    case ExecutionState.STEP_FAIL:
    case ExecutionState.ACT_FAIL:
      return WorkflowStage.ERROR;

    case ExecutionState.TASK_CANCEL:
      return WorkflowStage.IDLE;

    default:
      return WorkflowStage.RESEARCHING;
  }
}

function isTerminalState(state: ExecutionState): boolean {
  return (
    state === ExecutionState.TASK_OK ||
    state === ExecutionState.TASK_FAIL ||
    state === ExecutionState.TASK_CANCEL
  );
}

// ---------------------------------------------------------------------------
// Activity Engine class
// ---------------------------------------------------------------------------

export class ActivityEngine {
  private readonly _registry: TabRegistry;
  private readonly _groupManager: TaskGroupManager;
  private _currentTaskId: string | null = null;
  private _taskName: string | null = null;
  private _settings: GeneralSettingsConfig | null = null;
  /** Tabs told the agent is at work; null until this service worker has cleared what an earlier one left lit. */
  private _lit: Set<number> | null = null;
  /** What the running action said when it began, in words for a person. */
  private _doing = '';

  constructor(registry: TabRegistry, groupManager: TaskGroupManager) {
    this._registry = registry;
    this._groupManager = groupManager;
  }

  /** Called by TabOrchestrator when a new task begins. */
  setCurrentTask(taskId: string, taskName: string, settings: GeneralSettingsConfig): void {
    this._currentTaskId = taskId;
    this._taskName = taskName;
    this._settings = settings;
  }

  /**
   * Process an AgentEvent from the executor event stream.
   * This is wired into subscribeExecutionEvents() in background/index.ts.
   *
   * @param stopped - The agent has been stopped, so a pause means the task ended saved and nothing is at work.
   */
  async processEvent(event: AgentEvent, stopped = false): Promise<void> {
    const { state, data } = event;
    // The end of a navigator step says nothing to a person, and it came right after a question and took its place on the page.
    if (state === ExecutionState.STEP_OK && event.actor === Actors.NAVIGATOR) return;
    const taskId = data?.taskId ?? this._currentTaskId;

    const workflowStage = deriveWorkflowStage(event);
    const isActive = !isTerminalState(state) && !(stopped && state === ExecutionState.TASK_PAUSE);

    // Determine the current active tab from the registry
    const primaryTabs = this._registry.getByState(TabState.PRIMARY_ACTIVE);
    const activeTabId = primaryTabs[0]?.tabId ?? null;

    // Update the active tab's workflow stage in the registry
    if (activeTabId !== null && this._registry.has(activeTabId)) {
      this._registry.update(activeTabId, {
        workflowStage,
        state: isActive ? TabState.PRIMARY_ACTIVE : TabState.COMPLETE,
        lastAction: data?.details ?? '',
      });
    }

    // Show the enriched AGENT_STATUS in the active tab
    await this._broadcastAgentStatus(event, activeTabId, workflowStage, isActive);

    // Handle task completion
    if (isTerminalState(state) && taskId) {
      await this._onTaskComplete(taskId, state, activeTabId);
    }

    // Push updated state to storage for side panel
    await this._syncActiveState(activeTabId);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async _broadcastAgentStatus(
    event: AgentEvent,
    activeTabId: number | null,
    workflowStage: WorkflowStage,
    isActive: boolean,
  ): Promise<void> {
    const showBorder = this._settings?.showAmbientBorder ?? true;
    const showCapsule = this._settings?.showStatusCapsule ?? true;
    // A task's start carries its id, which says nothing to a person.
    // An action's result is written for the model ("Clicked button with index 0"), so its end keeps the words it began with.
    if (event.state === ExecutionState.ACT_START) this._doing = event.data?.details ?? '';
    const statusText =
      event.state === ExecutionState.TASK_START
        ? t('overlay_starting')
        : event.state === ExecutionState.ACT_FAIL
          ? t('overlay_anotherWay')
          : (event.state === ExecutionState.ACT_OK ? this._doing : event.data?.details) || t('overlay_working');
    // The overlay paints its working stages in the theme chosen in Appearance.
    const theme = THEME_RGB[(await appearanceSettingsStore.getSettings().catch(() => null))?.theme ?? 'lamplight'] ?? THEME_RGB.lamplight;

    // Every tab is told only when a task ends and at this worker's first event: an overlay may be lit in a tab it does not
    // know of. In between only the tabs it lit are, not every open tab at every event.
    const everyTab = this._lit === null || !isActive ? await chrome.tabs.query({}).catch(() => []) : [];
    const target = isActive ? activeTabId : null;
    const clear = new Set([...(this._lit ?? []), ...everyTab.flatMap(tab => tab.id ?? [])]);
    this._lit = new Set(target === null ? [] : [target]);

    for (const tabId of clear) {
      if (tabId !== target) chrome.tabs.sendMessage(tabId, { type: 'AGENT_STATUS', active: false }).catch(() => { /* no content script */ });
    }
    if (target === null) return;
    chrome.tabs.sendMessage(target, {
      type: 'AGENT_STATUS',
      active: true,
      status: statusText,
      showBorder,
      showCapsule,
      theme,
      workflowStage,
      taskName: this._taskName ?? undefined,
      // The capsule's progress ring fills with the steps the task has spent.
      step: event.data?.step,
      stepLimit: event.data?.maxSteps,
    }).catch(() => { /* no content script */ });
  }

  private async _onTaskComplete(taskId: string, state: ExecutionState, resultTabId: number | null = null): Promise<void> {
    logger.info(`ActivityEngine: task ${taskId} completed with state ${state}`);

    const taskTabs = this._registry.getByTaskId(taskId);

    // Mark all tabs for this task as complete (or error)
    const finalTabState = state === ExecutionState.TASK_FAIL ? TabState.ERROR : TabState.COMPLETE;
    for (const tab of taskTabs) {
      this._registry.update(tab.tabId, {
        state: finalTabState,
        workflowStage: state === ExecutionState.TASK_FAIL ? WorkflowStage.ERROR : WorkflowStage.COMPLETED,
      });
    }

    // What happens to the task's tabs is the user's choice (Settings → Advanced → When a task ends):
    //  - tidy (default): close the tabs the agent opened, keep the tab with the result and every tab the user had, ungroup;
    //  - bookmark: save the group's pages as a bookmarks folder, then tidy; if nothing could be saved, keep the group;
    //  - ungroup: ungroup everything, close nothing;
    //  - keep: leave the group in place, grey and collapsed.
    // The legacy "auto-close ephemeral tabs" switch means tidy.
    const groupUuid = `tg-${taskId}`;
    // Read now, not from the task's start: a resumed task (after the service worker restarted) never set them.
    const settings = (await generalSettingsStore.getSettings().catch(() => null)) ?? this._settings;
    const after = settings?.autoCloseEphemeralTabs ? 'tidy' : (settings?.afterTaskTabs ?? 'tidy');
    try {
      const saved = after === 'bookmark' ? await this._groupManager.bookmarkGroup(groupUuid) : 0;
      if (after === 'keep' || (after === 'bookmark' && saved === 0)) {
        await this._groupManager.markGroupComplete(groupUuid);
      } else {
        if (after === 'tidy' || after === 'bookmark') await this._closeAgentTabs(taskId, resultTabId);
        await this._groupManager.dissolveGroup(groupUuid);
      }
      logger.info(`ActivityEngine: finished tab group ${groupUuid} (${after}${saved ? `, ${saved} bookmarked` : ''})`);
    } catch (err) {
      logger.warning(`ActivityEngine: failed to finish group ${groupUuid}:`, err);
    }

    // Whatever is still open is the user's now: a follow-up task must not close it as the agent's.
    for (const tab of this._registry.getByTaskId(taskId)) this._registry.update(tab.tabId, { temporary: false });

    // Flush registry changes immediately
    await this._registry.flushNow();
  }

  /**
   * Closes the tabs the agent opened for a task, except the tab the task ended on (it holds the result) and any tab the
   * user is looking at now. Tabs the user had before the task are never registered as temporary, so they stay.
   */
  private async _closeAgentTabs(taskId: string, resultTabId: number | null): Promise<void> {
    const watched = new Set((await chrome.tabs.query({ active: true }).catch(() => [])).map(tab => tab.id));
    const agentTabs = this._registry.getEphemeral(taskId).filter(tab => tab.tabId !== resultTabId && !watched.has(tab.tabId));
    // Never close the last tab the task touched: if every agent tab would go, the newest stays.
    if (resultTabId === null && agentTabs.length > 0 && agentTabs.length === this._registry.getEphemeral(taskId).length) agentTabs.pop();
    for (const tab of agentTabs) {
      await chrome.tabs.remove(tab.tabId).catch(() => undefined);
      this._registry.remove(tab.tabId);
    }
    if (agentTabs.length > 0) logger.info(`ActivityEngine: closed ${agentTabs.length} tab(s) the agent opened`);
  }

  private async _syncActiveState(activeTabId: number | null): Promise<void> {
    try {
      // Find the active group from the active tab
      const activeTab = activeTabId ? this._registry.get(activeTabId) : null;
      const activeGroupId = activeTab?.groupId !== null && activeTab?.groupId !== undefined
        ? String(activeTab.groupId)
        : null;

      await tabOrchestrationStore.setActive(activeTabId, activeGroupId);
    } catch (err) {
      logger.error('ActivityEngine: failed to sync active state:', err);
    }
  }
}
